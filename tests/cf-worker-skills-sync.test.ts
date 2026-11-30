import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { runWorkerScheduled, type WorkerEnv } from "../cloudflare-worker/src/worker-node.ts";
import { skillsSyncStateKey } from "../cloudflare-worker/src/worker-skills.ts";
import { camelBuilderSkills } from "../src/api/builder.ts";
import { CAMEL_BOTS_SKILL_PREFIX, skillCatalogHash, type CamelRunSkillInput, type SkillPackage } from "../src/api/skills.ts";
import type { Db } from "../src/db.ts";

const tenantId = "tenant-test";
const apiKey = "key-test";
const env: WorkerEnv = {
  BUILDER_V2_TENANT: JSON.stringify({ tenantId, apiKey }),
  CREDIT_SKUS: "pack500:1565112043063746720,pack1000:1565112331611021502,pack2500:1565112515149570258,plan:1565112639636373534",
};
const listRequest = { method: "GET", path: "/v2/skills?prefix=camel-bots%2F" };
const tickTime = (minutesLater: number) => Date.UTC(2026, 10, 29, 18, 1 + minutesLater);

function makeMockDb() {
  const state = new Map<string, { value: string; updated_at: Date }>();
  const query = async (sql: string, params: unknown[] = []) => {
    const key = String(params[0]);
    if (sql.startsWith("select value, updated_at from ops_state")) {
      const row = state.get(key);
      return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
    }
    if (sql.startsWith("insert into ops_state (key, value, updated_at)")) {
      const [, value, updated_at] = params;
      assert.ok(typeof value === "string");
      assert.ok(updated_at instanceof Date);
      state.set(key, { value, updated_at });
      return { rows: [], rowCount: 1 };
    }
    return { rows: [], rowCount: 0 };
  };
  const db = {
    query,
    async connect() { return { query, release() {} }; },
    async end() {},
  } as unknown as Db;
  return { db, state };
}

function fakeSkillsApi(options: { unavailable?: boolean } = {}) {
  const remote = new Map<string, CamelRunSkillInput & { contentHash: string }>();
  const requests: { method: string; path: string }[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const { method } = request;
    if (url.pathname !== "/v2/skills" && !url.pathname.startsWith("/v2/skills/")) return Response.json({});
    requests.push({ method, path: `${url.pathname}${url.search}` });
    assert.equal(url.origin, "https://run.camelai.com");
    assert.equal(request.headers.get("authorization"), `Bearer ${apiKey}`);
    if (options.unavailable) return Response.json({}, { status: 503 });

    if (method === "GET" && url.pathname === "/v2/skills") {
      const prefix = url.searchParams.get("prefix") ?? "";
      assert.equal(prefix, CAMEL_BOTS_SKILL_PREFIX);
      const skills = [...remote]
        .filter(([slug]) => slug.startsWith(prefix))
        .map(([slug, { contentHash }]) => ({ slug, contentHash }));
      return Response.json({ skills });
    }
    const slug = url.pathname.slice("/v2/skills/".length);
    if (method === "PUT") {
      const text = await request.text();
      const body: CamelRunSkillInput = JSON.parse(text);
      const contentHash = `opaque-${createHash("sha256").update(text).digest("hex")}`;
      remote.set(slug, { ...body, contentHash });
      return Response.json({ slug, contentHash });
    }
    if (method === "DELETE") return Response.json({ ok: true, deleted: remote.delete(slug) });
    assert.fail(`Unexpected skills request: ${method} ${url.pathname}`);
  };
  return { remote, requests, fetch };
}

function tick(bindings: WorkerEnv, db: Db, fetch: typeof globalThis.fetch, minutesLater: number) {
  const now = tickTime(minutesLater);
  return runWorkerScheduled({ cron: "* * * * *", scheduledTime: now }, bindings, undefined, { db, fetch, now: () => now });
}

function assertCatalog(api: ReturnType<typeof fakeSkillsApi>, catalog: readonly SkillPackage[]) {
  const slugs = [...api.remote.keys()].filter(slug => slug.startsWith(CAMEL_BOTS_SKILL_PREFIX));
  assert.deepEqual(slugs.sort(), catalog.map(skill => skill.slug).sort());
  for (const skill of catalog) {
    const stored = api.remote.get(skill.slug);
    assert.ok(stored, skill.slug);
    assert.equal(stored.markdown, skill.markdown, skill.slug);
    assert.deepEqual(stored.files, skill.files, skill.slug);
  }
}

test("the cron syncs camel-builder's skills and remembers the catalog and opaque hashes between ticks", async () => {
  const { db, state } = makeMockDb();
  const api = fakeSkillsApi();
  api.remote.set("camel-bots/old-skill", { markdown: "# Old", contentHash: "old" });
  const keep = { markdown: "# Keep", contentHash: "keep" };
  api.remote.set("other/keep", keep);
  const catalog = camelBuilderSkills({ templates: true, paid: true });

  const first = await tick(env, db, api.fetch, 0);
  assert.deepEqual(first.skillsSynced, { upserted: catalog.length, deleted: 1 });
  assert.equal(first.errors.some(error => error.startsWith("skills_sync:")), false);
  assert.deepEqual(api.requests, [
    listRequest,
    ...catalog.map(skill => ({ method: "PUT", path: `/v2/skills/${skill.slug}` })),
    { method: "DELETE", path: "/v2/skills/camel-bots/old-skill" },
  ]);
  assertCatalog(api, catalog);
  assert.deepEqual(api.remote.get("other/keep"), keep);
  const row = state.get(skillsSyncStateKey(tenantId));
  assert.ok(row);
  assert.equal(row.updated_at.getTime(), tickTime(0));
  assert.equal(JSON.parse(row.value).catalog, skillCatalogHash(catalog));

  api.requests.length = 0;
  const fresh = await tick(env, db, api.fetch, 1);
  assert.equal(fresh.skillsSynced, undefined);
  assert.deepEqual(api.requests, []);

  const rechecked = await tick(env, db, api.fetch, 11);
  assert.deepEqual(rechecked.skillsSynced, { upserted: 0, deleted: 0 });
  assert.deepEqual(api.requests, [listRequest]);
  assert.equal(state.get(skillsSyncStateKey(tenantId))?.updated_at.getTime(), tickTime(11));

  api.requests.length = 0;
  const withoutTemplates = camelBuilderSkills({ templates: false, paid: true });
  assert.notEqual(skillCatalogHash(withoutTemplates), skillCatalogHash(catalog));
  const switched = await tick({ ...env, BUILDER_TEMPLATES: "off" }, db, api.fetch, 12);
  assert.ok(switched.skillsSynced);
  assert.ok(switched.skillsSynced.upserted > 0);
  assertCatalog(api, withoutTemplates);
});

test("the cron retries a failed skills sync on the next tick without saving its state", async () => {
  const { db, state } = makeMockDb();
  const api = fakeSkillsApi({ unavailable: true });
  for (const minute of [0, 1]) {
    const summary = await tick(env, db, api.fetch, minute);
    assert.ok(summary.errors.some(error => error.startsWith("skills_sync:") && error.includes("503")));
    assert.equal(summary.skillsSynced, undefined);
    assert.equal(state.size, 0);
  }
  assert.deepEqual(api.requests, [listRequest, listRequest]);
});

test("the cron skips skills sync without a tenant or with disabled or malformed switches", async () => {
  const { db, state } = makeMockDb();
  const api = fakeSkillsApi();
  for (const overrides of [
    { BUILDER_V2_TENANT: undefined },
    { CAMELRUN_SKILLS: "off" },
    { CAMELRUN_SKILLS: "bogus" },
    { BUILDER_TEMPLATES: "bogus" },
  ]) {
    const summary = await tick({ ...env, ...overrides }, db, api.fetch, 0);
    assert.equal(summary.skillsSynced, undefined);
    assert.equal(summary.errors.some(error => error.startsWith("skills_sync:")), false);
  }
  assert.deepEqual(api.requests, []);
  assert.equal(state.size, 0);
});
