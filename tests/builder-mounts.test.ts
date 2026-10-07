import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AgentRuntime, type Agents, type Mount } from "@camelai/run";
import {
  sameSourceMounts,
  verifyBuilderSourceMounts,
} from "../server/builder-source-mounts.ts";
import { Store } from "../server/store.ts";
import { SourceWorkspace } from "../server/source-workspace.ts";
import { LocalSourceRuntime } from "../server/source-local.ts";
import { LocalObjectStore } from "../server/file-pipeline/store.mjs";
import { BotService } from "../server/service.ts";
import { Builder } from "../server/builder.ts";
import { approval } from "./helpers/launch.ts";
const expected: Mount[] = [
  {
    volumeId: "synthetic-private-source",
    path: "/workspace/project",
    subpath: "project",
    mode: "rw",
  },
];
test("installed SDK reads rooted mount subpaths from its real HTTP transport without needless replacement", async () => {
  let gets = 0;
  const runtime = new AgentRuntime({
    apiKey: "LOCAL_FIXTURE_ONLY",
    url: "http://127.0.0.1:8790",
    fetch: async (input, init) => {
      assert.equal(
        new URL(String(input)).pathname,
        "/v1/agents/synthetic-agent/mounts",
      );
      assert.equal(init?.method, "GET");
      gets++;
      return new Response(
        JSON.stringify([{ ...expected[0], subpath: "/project" }]),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  assert.deepEqual(
    await verifyBuilderSourceMounts(runtime, "synthetic-agent", expected),
    { verified: true, replaced: false },
  );
  assert.equal(gets, 1);
});
test("full mount verification admits only the same directory and exact authority, denying traversal, encoding, extra mounts and malformed metadata", async () => {
  for (const subpath of ["project", "/project", "project/", "/project/"])
    assert.equal(
      sameSourceMounts([{ ...expected[0], subpath }], expected),
      true,
    );
  for (const bad of [
    [{ ...expected[0], volumeId: "foreign-or-export-fork" }],
    [{ ...expected[0], path: "/workspace/other" }],
    [{ ...expected[0], mode: "ro" }],
    [{ ...expected[0], mode: undefined }],
    [{ ...expected[0], subpath: "/project/../sibling" }],
    [{ ...expected[0], subpath: "%2fproject" }],
    [{ ...expected[0], subpath: "//project" }],
    [{ ...expected[0], subpath: "project-sibling" }],
    [{ ...expected[0], subpath: 123 }],
    [...expected, { ...expected[0], path: "/export" }],
    { mounts: expected },
    null,
  ]) {
    assert.equal(sameSourceMounts(bad, expected), false);
    let replaced = 0;
    await assert.rejects(
      verifyBuilderSourceMounts(
        {
          mounts: async () => bad as Mount[],
          setMounts: async () => {
            replaced++;
            return bad as Mount[];
          },
        },
        "synthetic-agent",
        expected,
      ),
      /do not match/,
    );
    assert.equal(replaced, 1);
  }
});
function setup(t: import("node:test").TestContext) {
  const directory = mkdtempSync(join(tmpdir(), "mount-budget-")),
    store = new Store(join(directory, "control.sqlite")),
    local = new LocalSourceRuntime(store),
    a = approval();
  const runtime = {
    kind: "camelrun" as const,
    me: () => local.me(),
    createVolume: () => local.createVolume(),
    volume: (id: string) => local.volume(id),
  };
  const source = new SourceWorkspace(
      store,
      new LocalObjectStore(join(directory, "objects")),
      runtime,
    ),
    bot = store.create("synthetic-owner", "Synthetic source builder", a);
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, source, bot, a };
}
test("launch mount failures reserve no model budget; source binding and reservation are persisted before the first run", async (t) => {
  const { store, source, bot, a } = setup(t);
  await source.migrate(bot);
  let denied = true,
    runs = 0;
  const agents = {
    runtime: {
      me: () => source.runtime.me(),
      mounts: async () => [
        {
          ...expected[0],
          volumeId: denied ? "unexpected-fork" : bot.workspace!.volumeId,
          subpath: "/project",
        },
      ],
      setMounts: async () => [],
    },
    upsert: async () => ({
      id: "synthetic-agent",
      run: async () => {
        runs++;
        assert.equal(
          store.get(bot.id, bot.owner).workspace!.agentId,
          "synthetic-agent",
        );
        assert.equal(
          (
            store.db
              .prepare("SELECT count(*) n FROM model_reservations")
              .get() as { n: number }
          ).n,
          1,
        );
        return { status: "completed", text: "Synthetic run; no inference" };
      },
      abort: async () => {},
      close: async () => {},
    }),
    close: async () => {},
  } as unknown as Agents;
  const previous = process.env.CAMELAI_API_KEY;
  process.env.CAMELAI_API_KEY = "LOCAL_FIXTURE_ONLY";
  const builder = new Builder(
      store,
      "camelrun",
      undefined,
      source,
      () => agents,
    ),
    service = new BotService(store, builder, {} as any, source, a);
  try {
    await assert.rejects(
      service.chat(bot, "Synthetic", "bad-mount"),
      /mounts could not be verified/,
    );
    assert.equal(runs, 0);
    assert.equal(
      (
        store.db.prepare("SELECT count(*) n FROM model_reservations").get() as {
          n: number;
        }
      ).n,
      0,
    );
    assert.equal(bot.workspace!.agentId, undefined);
    denied = false;
    await service.chat(bot, "Synthetic", "good-mount");
    assert.equal(runs, 1);
    await assert.rejects(
      service.chat(bot, "Replay", "good-mount"),
      /already reserved/,
    );
    assert.equal(runs, 1);
  } finally {
    await builder.close();
    if (previous === undefined) delete process.env.CAMELAI_API_KEY;
    else process.env.CAMELAI_API_KEY = previous;
  }
});
test("legacy pre-binding mount reservations are refunded once with replay evidence retained; bound or later exports never refund possible inference", async (t) => {
  const { store, source, bot, a } = setup(t);
  await source.migrate(bot);
  bot.messages.push({
    role: "user",
    text: "Synthetic blocked request",
    at: new Date().toISOString(),
  });
  store.save(bot);
  store.reserveModelBuild(a, bot.owner, bot.id, "legacy-blocked-1");
  store.reserveModelBuild(a, bot.owner, bot.id, "legacy-blocked-2");
  store.refundUnboundSourceBuilds(bot);
  store.refundUnboundSourceBuilds(bot);
  const refunds = () =>
    (
      store.db
        .prepare("SELECT count(*) n FROM model_reservation_refunds")
        .get() as { n: number }
    ).n;
  assert.equal(refunds(), 2);
  assert.equal(
    (
      store.db.prepare("SELECT count(*) n FROM model_reservations").get() as {
        n: number;
      }
    ).n,
    2,
  );
  assert.throws(
    () => store.reserveModelBuild(a, bot.owner, bot.id, "legacy-blocked-1"),
    /already reserved/,
  );
  store.reserveModelBuild(a, bot.owner, bot.id, "later-uncertain");
  await source.capture(bot, "later-export");
  store.refundUnboundSourceBuilds(bot);
  assert.equal(refunds(), 2);
  await source.bindAgent(bot, "synthetic-agent", bot.workspace!.tenant);
  store.refundUnboundSourceBuilds(bot);
  assert.equal(refunds(), 2);
  assert.throws(
    () => store.refundUnboundSourceBuilds({ ...bot, owner: "foreign" }),
    /not found/i,
  );
  const bound = store.create("synthetic-owner", "Bound source builder", a);
  await source.migrate(bound);
  store.reserveModelBuild(a, bound.owner, bound.id, "possibly-started");
  await source.bindAgent(bound, "bound-agent", bound.workspace!.tenant);
  store.refundUnboundSourceBuilds(bound);
  assert.equal(refunds(), 2);
});
