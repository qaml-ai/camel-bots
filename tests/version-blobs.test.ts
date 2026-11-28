import assert from "node:assert/strict";
import { test } from "node:test";
import type pg from "pg";
import { Bots } from "../src/api/bots.ts";
import { GuildAccess } from "../src/api/guild-access.ts";
import { compilePages, releasedPageAvailability } from "../src/api/pages.ts";
import { Schedules } from "../src/app/schedules.ts";
import {
  DEFAULT_VERSION_CACHE_BYTES,
  DEFAULT_VERSION_CACHE_ENTRIES,
  Versions,
} from "../src/app/versions.ts";
import {
  decodeVersionBlob,
  deleteBotVersionBlobs,
  encodeVersionBlob,
  getVersionBlobStore,
  loadVersionBlob,
  loadVersionPages,
  putVersionBlob,
  registerVersionBlobStore,
  versionBlobKey,
} from "../src/app/version-blobs.ts";
import { DEFAULT_PRUNE_BATCH_SIZE, DEFAULT_PRUNE_MAX_ROWS_PER_TICK } from "../src/ops/event-prune.ts";
import { Healer } from "../src/ops/healer.ts";
import { BotProfiler } from "../src/ops/profiler.ts";
import { voice as opsVoice } from "../src/ops/queries.ts";
import { MemoryObjectStore, Ownership, type ObjectStore } from "../src/storage/index.ts";
import {
  dryRunVersionBlobs,
  parseBackfillVersionBlobsArgs,
  runVersionBlobBackfill,
} from "../scripts/backfill-version-blobs.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

class CountingObjectStore extends MemoryObjectStore {
  gets = 0;
  puts = 0;
  deletes = 0;
  getDelayMs = 0;

  override async get(key: string) {
    this.gets++;
    if (this.getDelayMs > 0) await new Promise(resolve => setTimeout(resolve, this.getDelayMs));
    return super.get(key);
  }

  override async put(key: string, body: Uint8Array): Promise<void> {
    this.puts++;
    return super.put(key, body);
  }

  override async delete(key: string): Promise<void> {
    this.deletes++;
    return super.delete(key);
  }

  cloneCold(): CountingObjectStore {
    const copy = new CountingObjectStore();
    for (const [k, v] of this.objects) copy.objects.set(k, new Uint8Array(v));
    for (const [k, v] of this.modified) copy.modified.set(k, new Date(v));
    return copy;
  }
}

const memberPageTree = compilePages({
  "ui/home.tsx": 'import { Page, Section } from "@camel/ui"; export default (<Page title="Home" access="member"><Section title="Hi" /></Page>);',
}, {}).pages;

test("version-blobs: key format, gzip encode/decode, inline fast path, LRU cache, single-flight coalescing, and delete", async () => {
  assert.equal(versionBlobKey("my-bot", 3), "bot-versions/my-bot/3.json.gz");
  assert.equal(versionBlobKey("bot/with space", 1), "bot-versions/bot%2Fwith%20space/1.json.gz");

  const payload = {
    script: "export default { async message() { return '界'; } };",
    sourceMap: JSON.stringify({ version: 3, sources: ["bot.ts"], names: [], mappings: "AAAA" }),
    pages: memberPageTree,
  };
  const encoded = encodeVersionBlob(payload);
  assert.ok(encoded.byteLength > 0);
  assert.deepEqual(decodeVersionBlob(encoded), payload);

  const plainEncoded = encodeVersionBlob({ script: "export default {};" });
  assert.deepEqual(decodeVersionBlob(plainEncoded), { script: "export default {};" });

  assert.throws(() => decodeVersionBlob(new Uint8Array([1, 2, 3])));

  const store = new CountingObjectStore();
  // Inline fast path: never touches S3 even if blob_key is present and source_map/pages are legitimately null.
  const inline = await loadVersionBlob(store, {
    blob_key: "bot-versions/inline/1.json.gz",
    script: "inline-script",
    source_map: null,
    pages: null,
  });
  assert.deepEqual(inline, { script: "inline-script" });
  assert.equal(store.gets, 0);

  // putVersionBlob writes once and warms RAM LRU so immediate loadVersionBlob makes 0 S3 GETs.
  const key = await putVersionBlob(store, "warm", 1, payload);
  assert.equal(key, "bot-versions/warm/1.json.gz");
  assert.equal(store.puts, 1);
  const fromWarm = await loadVersionBlob(store, { blob_key: key, script: null });
  assert.deepEqual(fromWarm, payload);
  assert.equal(store.gets, 0, "putVersionBlob must pre-warm the per-ObjectStore LRU cache");

  // Cold ObjectStore: 20 concurrent loads coalesce into exactly 1 S3 GET, and subsequent loads make 0 S3 GETs.
  const cold = store.cloneCold();
  cold.getDelayMs = 15;
  const concurrent = await Promise.all(
    Array.from({ length: 20 }, () => loadVersionBlob(cold, { blob_key: key, script: null })),
  );
  assert.equal(cold.gets, 1, "concurrent cold misses must single-flight coalesce");
  for (const item of concurrent) assert.deepEqual(item, payload);

  await loadVersionBlob(cold, { blob_key: key, script: null });
  assert.equal(cold.gets, 1, "repeat read must hit RAM LRU with 0 S3 GETs");

  // Error cases
  await assert.rejects(loadVersionBlob(cold, { blob_key: null, script: null }), /neither inline script nor blob_key/);
  await assert.rejects(loadVersionBlob(undefined, { blob_key: key, script: null }), /requires an ObjectStore/);
  await assert.rejects(loadVersionBlob(cold, { blob_key: "bot-versions/missing/9.json.gz", script: null }), /Missing bot_versions blob/);

  // deleteBotVersionBlobs deletes only the target bot's prefix and evicts cache
  await putVersionBlob(cold, "warm", 2, { script: "v2" });
  await putVersionBlob(cold, "other", 1, { script: "keep" });
  await deleteBotVersionBlobs(cold, "warm");
  assert.equal(cold.objects.has("bot-versions/warm/1.json.gz"), false);
  assert.equal(cold.objects.has("bot-versions/warm/2.json.gz"), false);
  assert.equal(cold.objects.has("bot-versions/other/1.json.gz"), true);
  await assert.rejects(loadVersionBlob(cold, { blob_key: key, script: null }), /Missing bot_versions blob/);

  // Best-effort delete never throws on S3 errors
  const brokenStore: ObjectStore = {
    put: async () => {},
    get: async () => undefined,
    delete: async () => { throw new Error("s3 delete error"); },
    async *list() { yield { key: "bot-versions/err/1.json.gz", modified: new Date() }; },
  };
  await deleteBotVersionBlobs(brokenStore, "err");
});

test("Versions: dual-write, S3-only mode, warm RAM cache hits, expanded 1024-entry LRU, and failure cleanup", async () => {
  const { pool } = await testDatabase();
  const db = pool();

  assert.equal(DEFAULT_VERSION_CACHE_BYTES, 128 * 1024 * 1024);
  assert.equal(DEFAULT_VERSION_CACHE_ENTRIES, 1_024);

  const objects = new CountingObjectStore();
  const map = JSON.stringify({ version: 3, sources: ["bot.ts"], names: [], mappings: "AAAA" });

  // 1. Dual-write mode (default when s3Only is false/omitted)
  const dual = new Versions(db, { objects, s3Only: false });
  const v1 = await dual.create("dual-bot", "export default { v: 1 };", { commands: [] }, {
    sourceMap: map,
    pages: memberPageTree,
    handlers: ["message"],
  });
  assert.equal(v1.version, 1);
  assert.equal(objects.puts, 1);
  const dualRow = (await db.query("select blob_key, script, source_map, pages from bot_versions where bot = 'dual-bot' and version = 1")).rows[0];
  assert.equal(dualRow.blob_key, "bot-versions/dual-bot/1.json.gz");
  assert.equal(dualRow.script, "export default { v: 1 };");
  assert.equal(dualRow.source_map, map);
  assert.deepEqual(dualRow.pages, memberPageTree);

  // create() pre-populates bundles LRU: shared() hits RAM with 0 PG queries and 0 S3 GETs
  let pgQueries = 0;
  const origQuery = db.query.bind(db);
  (db as any).query = (...args: Parameters<pg.Pool["query"]>) => { pgQueries++; return (origQuery as any)(...args); };
  try {
    const sharedV1 = await dual.shared("dual-bot", 1);
    assert.equal(sharedV1?.script, "export default { v: 1 };");
    assert.equal(sharedV1?.sourceMap, map);
    assert.deepEqual(sharedV1?.pages, memberPageTree);
    assert.ok(Object.isFrozen(sharedV1));
    assert.equal(pgQueries, 0, "shared() immediately after create() must hit RAM with 0 PG queries");
    assert.equal(objects.gets, 0, "shared() immediately after create() must hit RAM with 0 S3 GETs");
  } finally {
    (db as any).query = origQuery;
  }

  // 2. S3-only mode: Postgres inline columns are NULL, blob_key is set
  const s3Only = new Versions(db, { objects, s3Only: true });
  const v2 = await s3Only.create("s3-bot", "export default { v: 2 };", { storage: "server" }, {
    sourceMap: map,
    pages: memberPageTree,
    handlers: ["command"],
  });
  await s3Only.release("s3-bot", v2.version);
  const s3Row = (await db.query("select blob_key, script, source_map, pages from bot_versions where bot = 's3-bot' and version = 1")).rows[0];
  assert.equal(s3Row.blob_key, "bot-versions/s3-bot/1.json.gz");
  assert.equal(s3Row.script, null);
  assert.equal(s3Row.source_map, null);
  assert.equal(s3Row.pages, null);

  // Cold reader hits S3 once on miss, then 0 times on cache hit
  const coldObjects = objects.cloneCold();
  const coldReader = new Versions(db, { objects: coldObjects });
  const loaded = await coldReader.shared("s3-bot", 1);
  assert.equal(loaded?.script, "export default { v: 2 };");
  assert.equal(loaded?.sourceMap, map);
  assert.deepEqual(loaded?.pages, memberPageTree);
  assert.equal(coldObjects.gets, 1, "cold miss must hit S3 exactly once");

  const loadedAgain = await coldReader.shared("s3-bot", 1);
  assert.equal(loadedAgain, loaded);
  assert.equal(coldObjects.gets, 1, "warm shared() hit must make 0 S3 GETs");

  // Even a second Versions instance sharing the same ObjectStore hits the shared BlobLru (0 S3 GETs)
  const secondReader = new Versions(db, { objects: coldObjects });
  const got = await secondReader.get("s3-bot", 1);
  assert.equal(got?.script, "export default { v: 2 };");
  assert.deepEqual(got?.pages, memberPageTree);
  const releasedPage = await secondReader.releasedPage("s3-bot");
  assert.deepEqual(releasedPage?.pages, memberPageTree);
  assert.equal(coldObjects.gets, 1, "shared per-ObjectStore BlobLru must serve get() and releasedPage() with 0 extra S3 GETs");

  // 3. Expanded 1,024-entry LRU keeps > 256 bundles warm
  const largeLru = new Versions(db);
  let loads = 0;
  largeLru.get = async (bot, version) => {
    loads++;
    return { bot, version, script: `s${version}`, manifest: {}, createdAt: 0 };
  };
  for (let i = 1; i <= 300; i++) await largeLru.shared("many", i);
  assert.equal(loads, 300);
  await largeLru.shared("many", 1);
  assert.equal(loads, 300, "entry 1 must still be cached at 300 entries (limit is 1,024)");

  // 4. Duplicate label failure cleans up unreferenced uploaded blob
  await s3Only.create("label-bot", "v1", {}, { label: "prod" });
  assert.equal(objects.objects.has("bot-versions/label-bot/1.json.gz"), true);
  await assert.rejects(s3Only.create("label-bot", "v2", {}, { label: "prod" }), /duplicate key/);
  // Allow best-effort async cleanup to settle
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(objects.objects.has("bot-versions/label-bot/2.json.gz"), false, "unreferenced blob from failed insert should be deleted");
  assert.equal(objects.objects.has("bot-versions/label-bot/1.json.gz"), true, "existing committed blob must remain untouched");
});

test("secondary SQL readers hydrate S3-offloaded bot_versions (pages, ops voice, profiler, healer, bots.nextSteps/list/remove, guild-access)", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const objects = new CountingObjectStore();
  registerVersionBlobStore(db, objects);
  assert.equal(getVersionBlobStore(db), objects);

  try {
    const versions = new Versions(db, { objects, s3Only: true });

    // Seed user + bot + discord_bots
    await db.query("insert into users (id, name) values ('u1', 'Owner') on conflict do nothing");
    await db.query("insert into app_bots (bot, owner, updated_at) values ('offload-bot', 'u1', now())");
    await db.query("insert into discord_bots (bot, name, description) values ('offload-bot', 'Offload Bot', 'Voice & pages test')");

    const voiceScript = `
      export default {
        async speech(e, ctx) {
          await ctx.voice.say("hello");
          await ctx.voice.stop();
          await ctx.sql.exec("select 1");
        }
      };
    `;
    const v = await versions.create(
      "offload-bot",
      voiceScript,
      { listen: true, speak: true, storage: "server" },
      { pages: memberPageTree, handlers: ["speech"] },
    );
    await versions.release("offload-bot", v.version);

    // Confirm inline columns are NULL in Postgres
    const raw = (await db.query("select script, source_map, pages, blob_key from bot_versions where bot = 'offload-bot' and version = 1")).rows[0];
    assert.equal(raw.script, null);
    assert.equal(raw.pages, null);
    assert.equal(raw.blob_key, "bot-versions/offload-bot/1.json.gz");

    // 1. releasedPageAvailability (src/api/pages.ts)
    const avail = await releasedPageAvailability(db, "offload-bot", v.version);
    assert.deepEqual(avail, { member: true, manager: true });

    // 2. ops/queries.ts voice()
    const voiceReport = await opsVoice(db, 3600);
    const entry = voiceReport.listening.find(row => row.bot === "offload-bot");
    assert.ok(entry, "listening bot should appear in ops voice report");
    assert.equal(entry.say, true);
    assert.equal(entry.converse, false);
    assert.equal(entry.stop, true);
    assert.equal(entry.speak, true);
    assert.equal(entry.speech, true);

    // 3. src/api/guild-access.ts bots()
    await db.query("insert into discord_guilds (guild, name, installed) values ('100000000000000001', 'Test Guild', true)");
    await db.query("insert into discord_bindings (bot, guild, channels, all_channels) values ('offload-bot', '100000000000000001', array['200000000000000001'], false)");
    const guildAccess = new GuildAccess({ db, auth: {} as any });
    const guildBots = await guildAccess.bots({ user: { id: "u1", name: "Owner" } } as any, "100000000000000001");
    assert.equal(guildBots.bots.length, 1);
    assert.equal(guildBots.bots[0]!.hasPage, true);

    // 4. src/api/bots.ts nextSteps() and list({ dashboard: true })
    const botsApi = new Bots({
      db,
      versions,
      rest: {} as any,
      dispatcher: {} as any,
      release: async () => {},
      drafts: { repoCodeChanged: async () => false, dashboardFiles: async () => ({ hasPage: false }) } as any,
      admin: {
        directory: { bot: async () => ({ id: "offload-bot", name: "Offload Bot", app: null }) },
        registrar: { syncGuild: async () => {} },
      } as any,
    });
    const steps = await botsApi.nextSteps("offload-bot");
    assert.equal(steps.needsChannel, false);
    assert.ok(steps.voice !== null, "nextSteps must hydrate offloaded script for voiceUse()");

    const listed = await botsApi.list("u1", "offload-bot", { dashboard: true });
    assert.equal(listed.length, 1);
    assert.equal(listed[0]!.dashboard?.live.length, 1);

    // 5. src/ops/profiler.ts (reads offloaded script from S3 and extracts features like `ai`)
    await db.query("update bot_releases set released_at = now() - interval '2 hours' where bot = 'offload-bot'");
    const camelRun = await fakeCamelRun();
    camelRun.settings.models = [camelRun.model("openai/gpt-6-luna")];
    camelRun.settings.runReply = () => ({
      output: { category: "utility", tags: [], summary: "Answers speech with voice replies", risk: "none", risk_reasons: [] },
      usage: { costUsd: 0.001 },
    });
    const ownership = new Ownership(db, { node: "test-node" });
    await ownership.start();
    try {
      const profiler = new BotProfiler({
        db,
        ownership,
        objects,
        url: camelRun.url,
        apiKey: camelRun.apiKey,
        fetch: camelRun.fetch,
      });
      const round = await profiler.run();
      assert.equal(round?.profiled, 1);
      assert.equal(camelRun.runs.length, 1);
      assert.ok(String(camelRun.runs[0]!.input).includes("ctx.voice.say"), "profiler must hydrate offloaded script");
      const insight = (await db.query("select features from bot_insights where bot = 'offload-bot'")).rows[0];
      assert.ok((insight.features as string[]).includes("database"), "profiler must extract features from offloaded script");
    } finally {
      await ownership.close();
      await camelRun.close();
    }

    // 6. src/ops/healer.ts (reads offloaded live script during shadow replay)
    const { rows: [evRow] } = await db.query(
      "insert into bot_events (bot, version, kind, ok, error, wall_ms, node) values ('offload-bot', 1, 'message', false, 'ReferenceError: boom', 5, 'n1') returning id::text as id",
    );
    await db.query(
      "insert into bot_event_payloads (event_id, bot, kind, ok, payload) values ($1, 'offload-bot', 'message', false, $2)",
      [evRow.id, JSON.stringify({ kind: "message", bot: "offload-bot", guild: "100000000000000001", channel: "200000000000000001", user: { id: "u1", name: "Owner" }, at: Date.now(), message: { id: "1", content: "hi", mentionsBot: true } })],
    );
    const replayedScripts: string[] = [];
    const healer = new Healer({
      db,
      objects,
      mode: "shadow",
      sources: async () => ({ "bot.ts": "export default { async message() { throw new Error('boom'); } };" }),
      scratch: async () => ({
        id: "scratch-1",
        files: async () => ({ "bot.ts": "export default { async message() { return; } };" }),
        remove: async () => {},
      }),
      worker: async () => "agent-1",
      prompt: async () => {},
      request: async () => ({ state: "completed", status: "completed", outcome: { result: { reply: "fixed", usage: { costUsd: 0.01 } } } }) as any,
      abort: async () => {},
      check: async () => ({ ok: true, problems: [] }),
      bundle: async () => ({ ok: true, script: "export default { async message() {} };", manifest: { storage: "server" } }),
      exportDatabase: async () => { throw new Error("empty"); },
      exportServerDatabase: async () => null,
      pool: {
        client: async () => ({
          shardSql: async () => ({ results: [{ rows: [] }] }),
          wipeShard: async () => {},
        }),
        open: () => {
          let onMsg: ((msg: any) => void) | undefined;
          let onClose: ((reason: string) => void) | undefined;
          return {
            dispatched: true,
            listen(cb: (msg: any) => void, closeCb: (reason: string) => void) { onMsg = cb; onClose = closeCb; },
            send(msg: any) {
              if (msg?.type === "request" && typeof msg.params?.code === "string") {
                replayedScripts.push(msg.params.code);
                queueMicrotask(() => onMsg?.({ type: "response", id: msg.id, result: undefined }));
              }
            },
            end() { onClose?.("ended"); },
          };
        },
      } as any,
      limits: { pollMs: 1 },
    });
    const attemptId = await healer.attempt({
      candidate: {
        bot: "offload-bot",
        name: "Offload Bot",
        version: 1,
        class: "runtime_error",
        kind: "ReferenceError: boom",
        count: 2,
        example: "ReferenceError: boom",
        eventIds: [evRow.id],
        eligible: true,
      } as any,
      signature: "sig-offload-1",
    }, new AbortController().signal);
    assert.ok(attemptId, "healer attempt should run");
    assert.ok(replayedScripts.some(s => s.includes("ctx.voice.say")), "healer must hydrate offloaded live script for replay");

    // 7. deleteBotVersionBlobs on bot deletion (Bots.remove)
    assert.equal(objects.objects.has("bot-versions/offload-bot/1.json.gz"), true);
    await deleteBotVersionBlobs(objects, "offload-bot");
    assert.equal(objects.objects.has("bot-versions/offload-bot/1.json.gz"), false);
  } finally {
    registerVersionBlobStore(db, null);
  }
});

test("backfill-version-blobs: arg parsing, dry-run, upload-only, verify, clear-inline, and corruption guard", async () => {
  assert.deepEqual(parseBackfillVersionBlobsArgs(["--dry-run"]), { mode: "dry-run", batchSize: 100, concurrency: 16 });
  assert.deepEqual(parseBackfillVersionBlobsArgs(["--upload-only", "--batch-size=50", "--concurrency=4", "--limit=10"]), {
    mode: "upload-only", batchSize: 50, concurrency: 4, limit: 10,
  });
  assert.throws(() => parseBackfillVersionBlobsArgs([]), /Specify one mode/);
  assert.throws(() => parseBackfillVersionBlobsArgs(["--dry-run", "--verify"]), /Conflicting modes/);

  const { pool } = await testDatabase();
  const db = pool();
  const inlineVersions = new Versions(db);
  const map = JSON.stringify({ version: 3, sources: ["bot.ts"], names: [], mappings: "AAAA" });

  await inlineVersions.create("bf-a", "script-a1", {}, { sourceMap: map, pages: memberPageTree });
  await inlineVersions.create("bf-a", "script-a2", {});
  await inlineVersions.create("bf-b", "script-b1", {}, { pages: memberPageTree });

  // 1. Dry-run
  const dry = await dryRunVersionBlobs(db);
  assert.equal(dry.totalRows, 3);
  assert.equal(dry.inlineRows, 3);
  assert.equal(dry.inlineWithoutBlobKey, 3);
  assert.equal(dry.offloadedRows, 0);
  assert.ok(dry.inlineBytes > 0);

  // 2. Upload-only with small batch size (tests keyset pagination across batches)
  const objects = new CountingObjectStore();
  const uploaded = await runVersionBlobBackfill(db, objects, { mode: "upload-only", batchSize: 2, concurrency: 2 });
  assert.equal(uploaded.scanned, 3);
  assert.equal(uploaded.uploaded, 3);
  assert.equal(uploaded.cleared, 0);
  assert.equal(uploaded.failures.length, 0);
  assert.equal(uploaded.batches, 2);

  // Inline columns must still be present after --upload-only
  const afterUpload = await dryRunVersionBlobs(db);
  assert.equal(afterUpload.inlineWithBlobKey, 3);
  assert.equal(afterUpload.inlineWithoutBlobKey, 0);
  assert.equal(afterUpload.offloadedRows, 0);

  // 3. Verify passes on all 3 blobs
  const verified1 = await runVersionBlobBackfill(db, objects, { mode: "verify", batchSize: 2, concurrency: 2 });
  assert.equal(verified1.verified, 3);
  assert.equal(verified1.failures.length, 0);

  // 4. Corruption guard: tamper with bf-b v1 in S3; --clear-inline must NOT clear bf-b v1!
  await objects.put("bot-versions/bf-b/1.json.gz", encodeVersionBlob({ script: "WRONG-SCRIPT" }));
  const cleared = await runVersionBlobBackfill(db, objects, { mode: "clear-inline", batchSize: 2, concurrency: 2 });
  assert.equal(cleared.cleared, 2, "only the 2 matching rows should be cleared");
  assert.equal(cleared.failures.length, 1);
  assert.equal(cleared.failures[0]!.bot, "bf-b");
  assert.match(cleared.failures[0]!.reason, /script mismatch/);

  // Confirm bf-a rows are cleared while bf-b still retains inline script safely!
  const rows = (await db.query("select bot, version, blob_key, script, source_map, pages from bot_versions order by bot, version")).rows;
  assert.equal(rows[0].script, null);
  assert.equal(rows[0].source_map, null);
  assert.equal(rows[0].pages, null);
  assert.equal(rows[1].script, null);
  assert.equal(rows[2].script, "script-b1", "corrupted blob must NEVER have its PG inline script cleared");

  // Fix bf-b blob and re-run clear-inline
  await objects.put("bot-versions/bf-b/1.json.gz", encodeVersionBlob({ script: "script-b1", pages: memberPageTree }));
  const cleared2 = await runVersionBlobBackfill(db, objects, { mode: "clear-inline", batchSize: 2, concurrency: 2 });
  assert.equal(cleared2.cleared, 1);
  assert.equal(cleared2.failures.length, 0);

  // Final verify + read back via Versions
  const finalVerify = await runVersionBlobBackfill(db, objects, { mode: "verify", batchSize: 2, concurrency: 2 });
  assert.equal(finalVerify.verified, 3);
  assert.equal(finalVerify.failures.length, 0);

  const reader = new Versions(db, { objects });
  const a1 = await reader.get("bf-a", 1);
  assert.equal(a1?.script, "script-a1");
  assert.equal(a1?.sourceMap, map);
  assert.deepEqual(a1?.pages, memberPageTree);
});

test("Schedules.nextDueMs() handles empty, paused-only, mixed paused/unpaused, alarm, and past-due schedules", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const schedules = new Schedules(db);

  // 1. Empty table -> null
  assert.equal(await schedules.nextDueMs(), null);

  // 2. Insert a schedule due in 10s and pause it -> null
  await db.query("insert into discord_bots (bot, name) values ('sched-bot', 'Sched Bot')");
  await db.query(`
    insert into bot_schedules (bot, name, source, cron, next_at)
    values ('sched-bot', 'paused-job', 'manifest', '* * * * *', now() + interval '10 seconds')
  `);
  await db.query(`
    insert into bot_schedule_pauses (bot, name, reason, signature, failures)
    values ('sched-bot', 'paused-job', 'test', 'test-sig', 3)
  `);
  assert.equal(await schedules.nextDueMs(), null, "all schedules paused must return null");

  // 3. Add an unpaused schedule due in 60s -> returns ~60_000ms (skips earlier paused job)
  await db.query(`
    insert into bot_schedules (bot, name, source, cron, next_at)
    values ('sched-bot', 'live-job', 'manifest', '* * * * *', now() + interval '60 seconds')
  `);
  const ms1 = await schedules.nextDueMs();
  assert.ok(ms1 !== null && ms1 > 45_000 && ms1 <= 65_000, `expected ~60s, got ${ms1}`);

  // 4. Add an alarm with a matching pause row due in 5s -> alarms ignore bot_schedule_pauses!
  await db.query(`
    insert into bot_schedule_pauses (bot, name, reason, signature, failures)
    values ('sched-bot', 'alarm-job', 'test', 'alarm-sig', 3)
  `);
  await db.query(`
    insert into bot_schedules (bot, name, source, cron, next_at, fire_at)
    values ('sched-bot', 'alarm-job', 'alarm', null, now() + interval '5 seconds', now() + interval '5 seconds')
  `);
  const ms2 = await schedules.nextDueMs();
  assert.ok(ms2 !== null && ms2 > 1_000 && ms2 <= 10_000, `expected alarm ~5s, got ${ms2}`);

  // 5. Add a past-due unpaused schedule -> returns 0
  await db.query(`
    insert into bot_schedules (bot, name, source, cron, next_at)
    values ('sched-bot', 'overdue-job', 'manifest', '* * * * *', now() - interval '5 seconds')
  `);
  assert.equal(await schedules.nextDueMs(), 0);
});

test("event-prune defaults are bumped to 50,000 rows/tick while keeping 5,000 batch size", () => {
  assert.equal(DEFAULT_PRUNE_BATCH_SIZE, 5_000);
  assert.equal(DEFAULT_PRUNE_MAX_ROWS_PER_TICK, 50_000);
});
