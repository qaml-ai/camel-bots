import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { Bots, sourceHash } from "../src/api/bots.ts";
import { createApi } from "../src/api/api.ts";
import { Builder } from "../src/api/builder.ts";
import { CamelFsRepoClient, Drafts, LIVE_REF, MAIN_REF, versionRef } from "../src/api/drafts.ts";
import { Versions } from "../src/app/versions.ts";
import { testDatabase } from "./storage-helpers.ts";

interface FakeFile {
  content: string;
  binary: boolean;
  base64: string | null;
}

interface FakeRepo {
  repoId: string;
  name: string;
  lineage: string;
  defaultRef: string;
  commits: Map<string, Map<string, FakeFile>>;
  refs: Map<string, string>;
  leases: Map<string, { holder: string; epoch: number; expiresAt: number }>;
  head: string;
  seq: number;
}

/**
 * Full-featured in-memory fake of the CamelRun v2 CamelFS `/v2/repos` API including
 * `/refs`, `/lease`, `/diff`, `/restore` (with CAS), `/fork`, `/ls`, `/files`, `/write`, `/read-all`.
 */
function createFakeCamelFsV2(opts: { apiKey?: string; disableDiff?: boolean } = {}) {
  const apiKey = opts.apiKey ?? "test-v2-key";
  let disableDiff = opts.disableDiff ?? false;
  const repos = new Map<string, FakeRepo>();
  const calls: Array<{ method: string; path: string; body?: any }> = [];
  let counter = 0;

  const hashOf = (s: string) => createHash("sha256").update(s).digest("hex");
  const treeHash = (files: Map<string, FakeFile>) =>
    hashOf([...files.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v.content}`).join("\0"));
  const commitHash = (repoId: string, seq: number, files: Map<string, FakeFile>) =>
    hashOf(`${repoId}:${seq}:${treeHash(files)}`);

  const fetcher: typeof fetch = async (input, init) => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    const auth = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get("authorization");
    if (auth !== `Bearer ${apiKey}`) return Response.json({ error: { code: "unauthorized", message: "Bad token" } }, { status: 401 });
    const rawBody = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: url.pathname + url.search, ...(rawBody !== undefined ? { body: rawBody } : {}) });

    if (method === "POST" && url.pathname === "/v2/repos") {
      const repoId = `repo_${++counter}`;
      const initFiles = new Map<string, FakeFile>();
      const head = commitHash(repoId, 0, initFiles);
      const commits = new Map([[head, initFiles]]);
      const refs = new Map([[MAIN_REF, head]]);
      const repo: FakeRepo = { repoId, name: rawBody?.name || repoId, lineage: `lin_${counter}`, defaultRef: MAIN_REF, commits, refs, leases: new Map(), head, seq: 0 };
      repos.set(repoId, repo);
      return Response.json({ repoId, name: repo.name, lineage: repo.lineage, defaultRef: repo.defaultRef, commit: head, tree: treeHash(initFiles), createdAt: Date.now() }, { status: 201 });
    }

    const match = /^\/v2\/repos\/([^/]+)(?:\/(.+))?$/.exec(url.pathname);
    if (!match) return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    const repoId = decodeURIComponent(match[1]!);
    const sub = match[2] ?? "";
    const repo = repos.get(repoId);
    if (!repo) return Response.json({ error: { code: "not_found", message: `Repository '${repoId}' not found` } }, { status: 404 });

    const resolveAt = (at?: string | null) => {
      const target = !at || at === repo.defaultRef || at === "main"
        ? (repo.refs.get(repo.defaultRef) ?? repo.head)
        : (repo.refs.get(at) ?? at);
      const tree = repo.commits.get(target);
      if (!tree) return null;
      return { commit: target, tree };
    };

    if (method === "GET" && sub === "") {
      const head = repo.refs.get(repo.defaultRef) ?? repo.head;
      return Response.json({
        repoId: repo.repoId, name: repo.name, lineage: repo.lineage, defaultRef: repo.defaultRef, commit: head,
        tree: treeHash(repo.commits.get(head)!),
        refs: [...repo.refs.entries()].map(([name, commit]) => ({
          name, commit, tree: treeHash(repo.commits.get(commit)!), updatedAt: Date.now(),
        })),
      });
    }

    if (method === "DELETE" && sub === "") {
      repos.delete(repoId);
      return Response.json({ deleted: true });
    }

    if (method === "POST" && sub === "refs") {
      const refName = String(rawBody?.ref ?? "");
      const current = repo.refs.get(refName);
      if (rawBody?.expectedCommit && current !== rawBody.expectedCommit) {
        return Response.json({ error: { code: "cas_conflict", message: "Ref CAS conflict" } }, { status: 409 });
      }
      if (rawBody?.delete) {
        repo.refs.delete(refName);
        return Response.json({ ref: refName, deleted: true });
      }
      const commit = String(rawBody?.commit ?? "");
      const tree = repo.commits.get(commit);
      if (!tree) return Response.json({ error: { code: "not_found", message: "Unknown commit" } }, { status: 404 });
      repo.refs.set(refName, commit);
      if (refName === repo.defaultRef) repo.head = commit;
      return Response.json({ ref: refName, commit, tree: treeHash(tree) });
    }

    if (method === "POST" && sub === "lease") {
      const refName = String(rawBody?.ref ?? "");
      const holder = String(rawBody?.holder ?? "");
      const existing = repo.leases.get(refName);
      if (rawBody?.release) {
        if (existing && existing.holder !== holder) return Response.json({ error: { code: "lease_conflict", message: "Lease held by another" } }, { status: 409 });
        repo.leases.delete(refName);
        return Response.json({ ref: refName, holder, epoch: existing?.epoch ?? 0, expiresAt: 0 });
      }
      if (existing && existing.holder !== holder && existing.expiresAt > Date.now()) {
        return Response.json({ error: { code: "lease_conflict", message: "Lease held by another" } }, { status: 409 });
      }
      const next = { holder, epoch: (existing?.epoch ?? 0) + 1, expiresAt: Date.now() + Number(rawBody?.ttlMs ?? 30_000) };
      repo.leases.set(refName, next);
      return Response.json({ ref: refName, ...next });
    }

    if (method === "GET" && sub === "diff") {
      if (disableDiff) return Response.json({ error: { code: "not_found", message: "Diff endpoint disabled" } }, { status: 404 });
      const fromRes = resolveAt(url.searchParams.get("from"));
      const toRes = resolveAt(url.searchParams.get("to"));
      if (!fromRes || !toRes) return Response.json({ error: { code: "not_found", message: "Unknown ref or commit" } }, { status: 404 });
      const pathFilter = url.searchParams.get("path")?.replace(/^\/+/, "");
      const statOnly = url.searchParams.get("statOnly") === "1";
      const allPaths = [...new Set([...fromRes.tree.keys(), ...toRes.tree.keys()])].sort();
      const files: Array<Record<string, unknown>> = [];
      let added = 0, modified = 0, deleted = 0;
      for (const p of allPaths) {
        if (pathFilter && p !== pathFilter && !p.startsWith(`${pathFilter}/`)) continue;
        const oldEntry = fromRes.tree.get(p);
        const newEntry = toRes.tree.get(p);
        if (!oldEntry && newEntry) {
          added++;
          files.push({
            path: p, status: "added", newHash: hashOf(newEntry.content), newSize: Buffer.byteLength(newEntry.content),
            additions: newEntry.content.split("\n").length, deletions: 0, binary: false,
            ...(statOnly ? {} : { patch: `--- /dev/null\n+++ b/${p}\n+${newEntry.content}` }),
          });
        } else if (oldEntry && !newEntry) {
          deleted++;
          files.push({
            path: p, status: "deleted", oldHash: hashOf(oldEntry.content), oldSize: Buffer.byteLength(oldEntry.content),
            additions: 0, deletions: oldEntry.content.split("\n").length, binary: false,
            ...(statOnly ? {} : { patch: `--- a/${p}\n+++ /dev/null\n-${oldEntry.content}` }),
          });
        } else if (oldEntry && newEntry && oldEntry.content !== newEntry.content) {
          modified++;
          files.push({
            path: p, status: "modified", oldHash: hashOf(oldEntry.content), newHash: hashOf(newEntry.content),
            oldSize: Buffer.byteLength(oldEntry.content), newSize: Buffer.byteLength(newEntry.content),
            additions: 1, deletions: 1, binary: false,
            ...(statOnly ? {} : { patch: `--- a/${p}\n+++ b/${p}\n-${oldEntry.content}\n+${newEntry.content}` }),
          });
        }
      }
      return Response.json({
        from: fromRes.commit,
        to: toRes.commit,
        fromTree: treeHash(fromRes.tree),
        toTree: treeHash(toRes.tree),
        identical: files.length === 0,
        summary: { added, modified, deleted, totalFiles: files.length },
        files,
        truncated: false,
      });
    }

    if (method === "POST" && sub === "fork") {
      const resolved = resolveAt(rawBody?.atCommit ?? rawBody?.sourceRef);
      if (!resolved) return Response.json({ error: { code: "not_found", message: "Unknown fork target" } }, { status: 404 });
      const forkId = `repo_${++counter}`;
      const forkedCommits = new Map<string, Map<string, FakeFile>>();
      for (const [k, v] of repo.commits) forkedCommits.set(k, new Map(v));
      const forkRefs = new Map([[repo.defaultRef, resolved.commit]]);
      const forked: FakeRepo = {
        repoId: forkId, name: rawBody?.name || forkId, lineage: repo.lineage, defaultRef: repo.defaultRef,
        commits: forkedCommits, refs: forkRefs, leases: new Map(), head: resolved.commit, seq: repo.seq,
      };
      repos.set(forkId, forked);
      return Response.json({
        repoId: forkId, name: forked.name, lineage: forked.lineage, defaultRef: forked.defaultRef,
        commit: resolved.commit, tree: treeHash(resolved.tree), createdAt: Date.now(),
      }, { status: 201 });
    }

    if (method === "GET" && sub === "read-all") {
      const resolved = resolveAt(url.searchParams.get("at"));
      if (!resolved) return Response.json({ error: { code: "not_found", message: "Unknown commit" } }, { status: 404 });
      const files = [...resolved.tree.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, entry]) => ({
        path, size: Buffer.byteLength(entry.content), mode: 0o644, hash: hashOf(entry.content),
        binary: entry.binary, content: entry.binary ? null : entry.content, base64: entry.base64,
      }));
      return Response.json({ commit: resolved.commit, files });
    }

    if (method === "GET" && sub === "files") {
      const path = (url.searchParams.get("path") ?? "").replace(/^\/+/, "");
      const resolved = resolveAt(url.searchParams.get("at"));
      const entry = resolved?.tree.get(path);
      if (!resolved || !entry) return Response.json({ error: { code: "not_found", message: "No such file" } }, { status: 404 });
      return Response.json({
        commit: resolved.commit, path, size: Buffer.byteLength(entry.content), mode: 0o644,
        binary: entry.binary, content: entry.binary ? null : entry.content, base64: entry.base64,
      });
    }

    if (method === "GET" && sub === "ls") {
      const resolved = resolveAt(url.searchParams.get("at"));
      if (!resolved) return Response.json({ error: { code: "not_found", message: "Unknown commit" } }, { status: 404 });
      const entries = [...resolved.tree.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([path, entry]) => ({
        path, type: "file" as const, size: Buffer.byteLength(entry.content), mode: 0o644, hash: hashOf(entry.content),
      }));
      return Response.json({ commit: resolved.commit, entries });
    }

    if (method === "POST" && sub === "write") {
      const targetRef = rawBody?.ref || repo.defaultRef;
      const currentCommit = repo.refs.get(targetRef) ?? repo.head;
      if (rawBody?.expectedCommit && rawBody.expectedCommit !== currentCommit) {
        return Response.json({ error: { code: "cas_conflict", message: "Commit conflict" } }, { status: 409 });
      }
      const next = new Map(repo.commits.get(currentCommit)!);
      const changed: string[] = [];
      for (const d of rawBody?.deletes ?? []) {
        next.delete(String(d).replace(/^\/+/, ""));
        changed.push(String(d));
      }
      for (const p of rawBody?.puts ?? []) {
        const clean = String(p.path).replace(/^\/+/, "");
        const content = p.base64 ? Buffer.from(p.base64, "base64").toString("utf8") : String(p.content ?? "");
        next.set(clean, { content, binary: false, base64: null });
        changed.push(clean);
      }
      repo.seq++;
      const nextCommit = commitHash(repoId, repo.seq, next);
      repo.commits.set(nextCommit, next);
      repo.refs.set(targetRef, nextCommit);
      if (targetRef === repo.defaultRef) repo.head = nextCommit;
      return Response.json({ commit: nextCommit, tree: treeHash(next), changed, totalBytes: 0 });
    }

    if (method === "POST" && sub === "restore") {
      const targetRef = rawBody?.ref || repo.defaultRef;
      const currentCommit = repo.refs.get(targetRef) ?? repo.head;
      if (rawBody?.expectedCommit && rawBody.expectedCommit !== currentCommit) {
        return Response.json({ error: { code: "cas_conflict", message: "Restore CAS conflict" } }, { status: 409 });
      }
      const resolvedTarget = resolveAt(rawBody?.targetCommit);
      if (!resolvedTarget) return Response.json({ error: { code: "not_found", message: "Unknown targetCommit" } }, { status: 404 });
      repo.seq++;
      const nextTree = new Map(resolvedTarget.tree);
      const nextCommit = commitHash(repoId, repo.seq, nextTree);
      repo.commits.set(nextCommit, nextTree);
      repo.refs.set(targetRef, nextCommit);
      if (targetRef === repo.defaultRef) repo.head = nextCommit;
      return Response.json({ commit: nextCommit, tree: treeHash(nextTree) });
    }

    return Response.json({ error: { code: "not_found", message: "Unhandled route" } }, { status: 404 });
  };

  return {
    repos,
    calls,
    fetcher,
    apiKey,
    url: "https://run.camelai.com/v2",
    setDisableDiff: (v: boolean) => { disableDiff = v; },
    clearCalls: () => { calls.length = 0; },
  };
}

const VALID_BOT_V1 = `
export const manifest = {
  commands: [{ name: "ping", description: "Ping v1" }],
};
export default {
  async command(_event: unknown, ctx: { reply(msg: string): Promise<void> }) {
    await ctx.reply("pong v1");
  },
};
`.trim();

const VALID_BOT_V1_MIG = `
export const manifest = {
  commands: [{ name: "ping", description: "Ping v1" }],
  migrations: ["create table if not exists pings (id integer primary key)"],
};
export default {
  async command(_event: unknown, ctx: { reply(msg: string): Promise<void> }) {
    await ctx.reply("pong v1");
  },
};
`.trim();

const VALID_BOT_V2_WITH_MIGRATION = `
export const manifest = {
  commands: [{ name: "ping", description: "Ping v2" }, { name: "stats", description: "Show stats" }],
  migrations: [
    "create table if not exists pings (id integer primary key)",
    "alter table pings add column n integer not null default 0",
  ],
};
export default {
  async command(_event: unknown, ctx: { reply(msg: string): Promise<void> }) {
    await ctx.reply("pong v2");
  },
};
`.trim();

const VALID_BOT_V2_NO_MIGRATION = `
export const manifest = {
  commands: [{ name: "ping", description: "Ping v2" }, { name: "pong", description: "Pong" }],
};
export default {
  async command(_event: unknown, ctx: { reply(msg: string): Promise<void> }) {
    await ctx.reply("pong v2");
  },
};
`.trim();

async function makeBotsHarness(db: any, cfs: ReturnType<typeof createFakeCamelFsV2>) {
  const drafts = new Drafts(db, {} as never, bot => `bot-${bot}`, { url: cfs.url, apiKey: cfs.apiKey, fetch: cfs.fetcher });
  const versions = new Versions(db);
  const bots = new Bots({
    db,
    drafts,
    versions,
    admin: {} as never,
    rest: {} as never,
    dispatcher: {} as never,
    release: async (bot, version, healBase) => {
      await versions.release(bot, version, db, healBase);
    },
  });
  return { drafts, versions, bots };
}

test("CamelFsRepoClient supports updateRef, leaseRef, diffRepo, forkRepo, lsRepo, readRepoFile, and restoreRepo CAS", async () => {
  const cfs = createFakeCamelFsV2();
  const client = new CamelFsRepoClient({ url: cfs.url, apiKey: cfs.apiKey, fetch: cfs.fetcher });

  const created = await client.createRepo("client-test");
  const w1 = await client.write(created.repoId, { puts: [{ path: "bot.ts", content: "v1" }] });
  const w2 = await client.write(created.repoId, { puts: [{ path: "bot.ts", content: "v2" }] });

  // updateRef + CAS
  const tag = await client.updateRef(created.repoId, { ref: versionRef(1), commit: w1.commit });
  assert.equal(tag.commit, w1.commit);
  assert.ok(tag.tree);
  await assert.rejects(() => client.updateRef(created.repoId, { ref: versionRef(1), commit: w2.commit, expectedCommit: "wrong" }), { status: 409 });

  // leaseRef acquire + conflict + release
  const lease = await client.leaseRef(created.repoId, { ref: MAIN_REF, holder: "worker-a", ttlMs: 10_000 });
  assert.equal(lease.holder, "worker-a");
  assert.equal(lease.epoch, 1);
  await assert.rejects(() => client.leaseRef(created.repoId, { ref: MAIN_REF, holder: "worker-b" }), { status: 409 });
  await client.leaseRef(created.repoId, { ref: MAIN_REF, holder: "worker-a", release: true });

  // diffRepo
  const diff = await client.diffRepo(created.repoId, { from: w1.commit, to: w2.commit });
  assert.equal(diff.identical, false);
  assert.equal(diff.summary.modified, 1);
  assert.equal(diff.files[0]?.path, "bot.ts");
  assert.ok(diff.files[0]?.patch?.includes("-v1"));

  // lsRepo & readRepoFile
  const ls = await client.lsRepo(created.repoId, { at: w1.commit, recursive: true });
  assert.deepEqual(ls.entries.map(e => e.path), ["bot.ts"]);
  const file = await client.readRepoFile(created.repoId, "bot.ts", { at: w1.commit });
  assert.equal(file.content, "v1");

  // forkRepo
  const forked = await client.forkRepo(created.repoId, { name: "forked", atCommit: w1.commit });
  assert.equal((await client.readRepoFile(forked.repoId, "bot.ts")).content, "v1");

  // restoreRepo with expectedCommit CAS
  await assert.rejects(() => client.restoreRepo(created.repoId, { targetCommit: w1.commit, expectedCommit: "wrong" }), { status: 409 });
  const restored = await client.restoreRepo(created.repoId, { targetCommit: w1.commit, expectedCommit: w2.commit, message: "back to v1" });
  assert.equal(restored.tree, w1.tree);
  const info = await client.getRepo(created.repoId);
  const mainRef = info.refs?.find(r => r.name === MAIN_REF);
  assert.equal(mainRef?.tree, w1.tree);
});

test("Tree/code-hash dirty checks ignore NOTES.md-only edits, rollbacks preserve immutable bot_versions.commit_sha, and Builder.unpublished aligns with HEAD", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const cfs = createFakeCamelFsV2();
  const { drafts, bots } = await makeBotsHarness(db, cfs);
  const owner = "400000000000000001";
  const bot = "b_tree_1";

  await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'treebot')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);

  await drafts.ensureRepo(bot);
  const w1 = await drafts.write(bot, [
    { path: "bot.ts", content: VALID_BOT_V1, version: 1 },
    { path: "NOTES.md", content: "# Initial notes", version: 0 },
  ]);
  const v1 = await bots.release(bot, undefined, owner);
  assert.equal(v1.version, 1);

  // Release tagged refs/camel/v/1 and refs/camel/live.
  const repoAfterV1 = await drafts.getRepo(bot);
  assert.equal(repoAfterV1?.refs?.find(r => r.name === versionRef(1))?.commit, w1.commit);
  assert.equal(repoAfterV1?.refs?.find(r => r.name === LIVE_REF)?.commit, w1.commit);

  // Edit NOTES.md ONLY -> unsaved, draftChanged, and savedIsLive all report clean (false / true)!
  await drafts.write(bot, [{ path: "NOTES.md", content: "# Updated notes only", version: 1 }]);
  assert.equal(await drafts.unsaved(bot), false);
  assert.equal((await bots.get(owner, bot)).draftChanged, false);
  assert.equal((await bots.live(bot)).savedIsLive, true);

  // Edit bot.ts -> dirty!
  const w2 = await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V2_NO_MIGRATION, version: 1 }]);
  assert.equal(await drafts.unsaved(bot), true);
  assert.equal((await bots.get(owner, bot)).draftChanged, true);
  assert.equal((await bots.live(bot)).savedIsLive, false);

  // Builder.unpublished detects HEAD code change even though app_bots.saved_hash still matches v1!
  const builder = new Builder({
    db, bots, drafts, auth: {} as never, credits: {} as never,
    publicUrl: "https://bots.example",
    camelRun: { url: "https://run.example", apiKey: "unused", fetch: cfs.fetcher },
    v2Tenant: { tenantId: "tnt_1", apiKey: cfs.apiKey },
  });
  const unpubWhenDirty = await builder.unpublished(owner, "publish it");
  assert.ok(unpubWhenDirty && unpubWhenDirty.includes("@treebot"), "Builder.unpublished should detect HEAD code changes");

  // Revert bot.ts edit back to v1 -> dirty check returns false again!
  await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V1, version: 1 }]);
  assert.equal(await drafts.unsaved(bot), false);
  assert.equal(await builder.unpublished(owner, "publish it"), null);

  // Now release v2, then roll back to v1!
  await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V2_NO_MIGRATION, version: 1 }]);
  const v2 = await bots.release(bot, undefined, owner);
  assert.equal(v2.version, 2);
  const { rows: [v1RowBefore] } = await db.query("select commit_sha from bot_versions where bot = $1 and version = 1", [bot]);
  assert.equal(v1RowBefore.commit_sha, w1.commit);

  const v3 = await bots.rollback(bot, 1, owner);
  assert.equal(v3.version, 3);
  assert.equal(v3.rolledBackFrom, 1);

  // Rollback MUST NOT mutate bot_versions.commit_sha — both v1 and v3 point to immutable v1 commit_sha!
  const { rows: verRows } = await db.query("select version, commit_sha from bot_versions where bot = $1 order by version asc", [bot]);
  assert.equal(verRows[0].commit_sha, w1.commit);
  assert.equal(verRows[2].commit_sha, w1.commit);
  assert.notEqual(await drafts.headCommit(bot), w1.commit); // HEAD is the new forward restore commit

  // refs/camel/v/3 and refs/camel/live point to v1's immutable commit, whose tree matches HEAD's tree!
  const repoAfterRollback = await drafts.getRepo(bot);
  assert.equal(repoAfterRollback?.refs?.find(r => r.name === versionRef(3))?.commit, w1.commit);
  assert.equal(repoAfterRollback?.refs?.find(r => r.name === LIVE_REF)?.commit, w1.commit);

  // O(1) tree-hash fast path: unsaved() returns false with ZERO `ls` calls!
  cfs.clearCalls();
  assert.equal(await drafts.unsaved(bot), false);
  assert.equal(cfs.calls.filter(c => c.path.includes("/ls")).length, 0, "Tree-hash match should avoid ls calls");
  assert.equal((await bots.get(owner, bot)).draftChanged, false);
  assert.equal(w2.commit !== w1.commit, true);
});

test("Side-ref pinRelease fast-forwards untouched main via CAS and leaves dirty draft main completely untouched", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const cfs = createFakeCamelFsV2();
  const { drafts, bots } = await makeBotsHarness(db, cfs);
  const owner = "400000000000000002";
  const bot = "b_sideref_1";

  await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'sidebot')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);

  const repoId = await drafts.ensureRepo(bot);
  const w1 = await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V1, version: 1 }]);
  const v1 = await bots.release(bot, undefined, owner);
  assert.equal(v1.version, 1);

  // Case 1: Draft == live -> releaseSources writes on side ref, tags v2 & live, cleans up temp ref, and CAS fast-forwards main!
  cfs.clearCalls();
  const patchedV2 = VALID_BOT_V1.replace("pong v1", "pong v2 patched");
  const r2 = await bots.releaseSources(bot, { "bot.ts": patchedV2 }, { expectedVersion: 1, user: owner });
  assert.equal(r2.version, 2);

  // Verify NO restore calls happened, temp ref was cleaned up, and main fast-forwarded cleanly to r2.commitSha!
  assert.equal(cfs.calls.filter(c => c.path.endsWith("/restore")).length, 0);
  const repoAfterR2 = await drafts.getRepo(bot);
  assert.equal(repoAfterR2?.refs?.some(r => r.name.startsWith("refs/camel/tmp/")), false, "Temp side ref must be deleted");
  assert.equal(repoAfterR2?.refs?.find(r => r.name === MAIN_REF)?.commit, r2.commitSha);
  assert.equal(repoAfterR2?.refs?.find(r => r.name === LIVE_REF)?.commit, r2.commitSha);
  assert.equal(repoAfterR2?.refs?.find(r => r.name === versionRef(2))?.commit, r2.commitSha);
  assert.equal((await drafts.readFile(bot, "bot.ts"))?.content, patchedV2);

  // Case 2: User has draft edits on main -> releaseSources against v2 writes on side ref, publishes v3, and NEVER touches main!
  const userDraftCode = VALID_BOT_V1.replace("pong v1", "user wip draft");
  const userDraftWrite = await drafts.write(bot, [{ path: "bot.ts", content: userDraftCode, version: 1 }]);
  cfs.clearCalls();
  const patchedV3 = VALID_BOT_V1.replace("pong v1", "pong v3 hotfix");
  const r3 = await bots.releaseSources(bot, { "bot.ts": patchedV3 }, { expectedVersion: 2, user: owner });
  assert.equal(r3.version, 3);

  assert.equal(cfs.calls.filter(c => c.path.endsWith("/restore")).length, 0);
  const mainWrites = cfs.calls.filter(c => c.method === "POST" && c.path === `/v2/repos/${repoId}/write` && (!c.body?.ref || c.body.ref === MAIN_REF));
  assert.equal(mainWrites.length, 0, "Off-HEAD release must never write directly to refs/heads/main");
  assert.equal(await drafts.headCommit(bot), userDraftWrite.commit, "User draft HEAD must remain completely untouched");
  assert.equal((await drafts.readFile(bot, "bot.ts"))?.content, userDraftCode);
  assert.equal((await drafts.version(bot, 3))?.["bot.ts"], patchedV3);
  assert.equal(w1.commit !== r3.commitSha, true);
});

test("resetDraft supports live (with legacy fallback), pre_brief, version number + migrationWarning, and never touches live", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const cfs = createFakeCamelFsV2();
  const { drafts, bots } = await makeBotsHarness(db, cfs);
  const owner = "400000000000000003";
  const bot = "b_reset_1";

  await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'resetbot')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);

  const repoId = await drafts.ensureRepo(bot);
  const w1 = await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V1_MIG, version: 1 }]);
  await bots.release(bot, undefined, owner); // v1 (1 migration step)

  const w2 = await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V2_WITH_MIGRATION, version: 1 }]);
  await bots.release(bot, undefined, owner); // v2 (2 migration steps)

  // Simulate manager brief recording base_commit = w2.commit and making broken draft edits.
  await db.query(`
    insert into manager_briefs (id, bot, agent, person, builder_agent, request, notice, task, prompt, state, status, base_commit)
    values ('mb_1', $1, 'agt_m1', $2, 'agt_b1', 'mb_1', 'mb_1_n', 'break it', 'prompt', 'ended', 'done', $3)`,
    [bot, owner, w2.commit]);
  await drafts.write(bot, [{ path: "bot.ts", content: "export const broken = ;;;", version: 1 }]);

  // 1. resetDraft(target: "pre_brief") restores HEAD to base_commit without touching live.
  const preBriefRes = await bots.resetDraft(bot, { target: "pre_brief", user: owner });
  assert.equal(preBriefRes.target, "pre_brief");
  assert.equal(preBriefRes.targetCommit, w2.commit);
  assert.equal(preBriefRes.briefId, "mb_1");
  assert.equal(preBriefRes.migrationWarning, undefined);
  assert.equal((await drafts.readFile(bot, "bot.ts"))?.content, VALID_BOT_V2_WITH_MIGRATION);

  // 2. resetDraft(target: 1) restores HEAD to v1 AND reports migrationWarning because v2 has migrations!
  const v1Res = await bots.resetDraft(bot, { target: 1, user: owner });
  assert.equal(v1Res.target, 1);
  assert.equal(v1Res.version, 1);
  assert.equal(v1Res.targetCommit, w1.commit);
  assert.ok(v1Res.migrationWarning && /migration|step/i.test(v1Res.migrationWarning), `Expected migrationWarning, got ${v1Res.migrationWarning}`);
  assert.equal((await drafts.readFile(bot, "bot.ts"))?.content, VALID_BOT_V1_MIG);
  // Live release MUST still be v2!
  assert.equal((await bots.live(bot)).releasedVersion, 2);

  // 3. Delete refs/camel/live to simulate an older bot before ref tagging -> resetDraft("live") falls back gracefully to bot_versions.commit_sha!
  await drafts.repoClient!.updateRef(repoId, { ref: LIVE_REF, delete: true });
  const liveRes = await bots.resetDraft(bot, { target: "live", user: owner });
  assert.equal(liveRes.target, "live");
  assert.equal(liveRes.version, 2);
  assert.equal(liveRes.targetCommit, w2.commit);
  assert.equal(liveRes.migrationWarning, undefined);
  assert.equal((await drafts.readFile(bot, "bot.ts"))?.content, VALID_BOT_V2_WITH_MIGRATION);
  assert.equal(await drafts.unsaved(bot), false);
});

test("diffDraft, Bots.changes (via diffRepo + ls fallback), zero-blob file ops, and zero-copy scratch fork", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const cfs = createFakeCamelFsV2();
  const { drafts, bots } = await makeBotsHarness(db, cfs);
  const owner = "400000000000000004";
  const bot = "b_diff_1";

  await db.query("insert into users (id, name) values ($1, 'Owner')", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'diffbot')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);

  await drafts.ensureRepo(bot);
  const w1 = await drafts.write(bot, [
    { path: "bot.ts", content: VALID_BOT_V1, version: 1 },
    { path: "NOTES.md", content: "# v1", version: 0 },
  ]);
  await bots.release(bot, undefined, owner);

  // Zero-blob Bots.files, Bots.versionFiles, and single-file Bots.readFile, Bots.readVersionFile: ZERO /read-all calls!
  cfs.clearCalls();
  const curFiles = await bots.files(bot);
  assert.deepEqual(curFiles.map(f => f.path), ["NOTES.md", "bot.ts"]);
  const v1Files = await bots.versionFiles(bot, 1);
  assert.deepEqual(v1Files.map(f => f.path), ["NOTES.md", "bot.ts"]);
  assert.equal((await bots.readFile(bot, "bot.ts")).content, VALID_BOT_V1);
  assert.equal((await bots.readVersionFile(bot, 1, "bot.ts")).content, VALID_BOT_V1);
  assert.equal(cfs.calls.filter(c => c.path.includes("/read-all")).length, 0, "files/readFile/versionFiles/readVersionFile must never call read-all");

  // Bots.changes when unchanged: uses /diff?statOnly=1 with ZERO /read-all calls!
  cfs.clearCalls();
  const unchanged = await bots.changes(bot);
  assert.deepEqual(unchanged.files, []);
  assert.equal(cfs.calls.filter(c => c.path.includes("/diff")).length, 1);
  assert.equal(cfs.calls.filter(c => c.path.includes("/read-all")).length, 0);

  // Edit bot.ts + add lib/helper.ts + edit NOTES.md
  await drafts.write(bot, [
    { path: "bot.ts", content: VALID_BOT_V2_NO_MIGRATION, version: 1 },
    { path: "lib/helper.ts", content: "export const ok = true;", version: 0 },
    { path: "NOTES.md", content: "# v2 notes", version: 1 },
  ]);

  // diffDraft returns full patch diff from live -> HEAD
  const diff = await bots.diffDraft(bot);
  assert.equal(diff.identical, false);
  assert.equal(diff.from, w1.commit);
  assert.equal(diff.summary.added, 1);
  assert.equal(diff.summary.modified, 2); // bot.ts + NOTES.md
  assert.ok(diff.files.some(f => f.path === "lib/helper.ts" && f.status === "added"));

  // Bots.changes excludes NOTES.md and calls /diff?statOnly=1 (only 1 read-all for HEAD bundle, ZERO live read-all)
  cfs.clearCalls();
  const changed = await bots.changes(bot);
  assert.deepEqual(changed.files, [
    { path: "bot.ts", change: "changed" },
    { path: "lib/helper.ts", change: "added" },
  ]);
  assert.deepEqual(changed.commands, { added: ["pong"], removed: [] });
  assert.equal(cfs.calls.filter(c => c.path.includes("/read-all")).length, 1, "Should only read HEAD once to bundle, never live version");

  // Bots.changes falls back cleanly to zero-blob `ls` when /diff returns 404!
  cfs.setDisableDiff(true);
  cfs.clearCalls();
  const fallbackChanged = await bots.changes(bot);
  assert.deepEqual(fallbackChanged.files, [
    { path: "bot.ts", change: "changed" },
    { path: "lib/helper.ts", change: "added" },
  ]);
  assert.equal(cfs.calls.filter(c => c.path.includes("/ls")).length, 2);
  assert.equal(cfs.calls.filter(c => c.path.includes("/read-all")).length, 1);

  // Drafts.scratch uses zero-copy /fork with ZERO /write uploads when files match forked commit!
  cfs.clearCalls();
  const scratch = await drafts.scratch(bot, "heal-1", { "bot.ts": VALID_BOT_V1, "NOTES.md": "# v1" }, { version: 1 });
  assert.equal(cfs.calls.filter(c => c.path.endsWith("/fork")).length, 1, "scratch must use zero-copy fork");
  assert.equal(cfs.calls.filter(c => c.path.endsWith("/write")).length, 0, "scratch must do zero file writes when matching forked commit");
  assert.deepEqual(await scratch.files(), { "bot.ts": VALID_BOT_V1, "NOTES.md": "# v1" });
  await scratch.remove();
});

test("HTTP POST /api/bots/:id/draft/reset and GET /api/bots/:id/diff work end-to-end and respect manager_busy", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const cfs = createFakeCamelFsV2();
  const { drafts, bots } = await makeBotsHarness(db, cfs);
  const owner = "400000000000000005";
  const bot = "b_http_1";

  await db.query("insert into users (id, name) values ($1, 'Http Owner')", [owner]);
  await db.query("insert into discord_bots (bot, name) values ($1, 'httpbot')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot, owner]);

  await drafts.ensureRepo(bot);
  await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V1, version: 1 }]);
  await bots.release(bot, undefined, owner);
  await drafts.write(bot, [{ path: "bot.ts", content: VALID_BOT_V2_NO_MIGRATION, version: 1 }]);

  let busy = false;
  const api = createApi({
    publicUrl: "https://bots.example",
    discord: { clientId: "100000000000000000", clientSecret: "test-secret" },
    auth: { session: async () => ({ id: "sess_1", user: { id: owner, name: "Http Owner" } }) } as never,
    bots,
    ideas: {} as never,
    directory: {} as never,
    builder: { managerBusy: async () => busy } as never,
  });

  // GET /api/bots/:id/diff
  const diffRes = await api(new Request(`https://bots.example/api/bots/${bot}/diff`));
  assert.equal(diffRes?.status, 200);
  const diffJson = await diffRes!.json();
  assert.equal(diffJson.identical, false);
  assert.equal(diffJson.summary.modified, 1);
  assert.equal(diffJson.files[0].path, "bot.ts");

  // POST /api/bots/:id/draft/reset and POST /api/bots/:id/release blocked with 409 when manager is busy
  busy = true;
  const busyRes = await api(new Request(`https://bots.example/api/bots/${bot}/draft/reset`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-requested-with": "camel-bots", origin: "https://bots.example" },
    body: JSON.stringify({ target: "live" }),
  }));
  assert.equal(busyRes?.status, 409);
  assert.equal((await busyRes!.json()).error.code, "manager_busy");
  const busyReleaseRes = await api(new Request(`https://bots.example/api/bots/${bot}/release`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-requested-with": "camel-bots", origin: "https://bots.example" },
    body: JSON.stringify({}),
  }));
  assert.equal(busyReleaseRes?.status, 409);
  assert.equal((await busyReleaseRes!.json()).error.code, "manager_busy");

  // POST /api/bots/:id/draft/reset succeeds once manager is idle
  busy = false;
  const resetRes = await api(new Request(`https://bots.example/api/bots/${bot}/draft/reset`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-requested-with": "camel-bots", origin: "https://bots.example" },
    body: JSON.stringify({ target: "live" }),
  }));
  assert.equal(resetRes?.status, 200);
  const resetJson = await resetRes!.json();
  assert.equal(resetJson.target, "live");
  assert.equal(resetJson.version, 1);
  assert.equal((await drafts.readFile(bot, "bot.ts"))?.content, VALID_BOT_V1);
});
