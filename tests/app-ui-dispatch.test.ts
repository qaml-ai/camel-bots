import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Dispatcher, type DispatcherOptions, type PreviewRequest, type PreviewResult } from "../src/app/dispatcher.ts";
import { previewCopySelection } from "../src/app/server-copy.ts";
import { Versions } from "../src/app/versions.ts";
import { Outbound } from "../src/app/outbound.ts";
import { previewStore } from "../src/api/bots.ts";
import { MemoryBotDirectory, SendLimiter } from "../src/discord/index.ts";
import type { CodeExecutor, Guest } from "../src/runtime/codemode.ts";
import { Rpc, type WireMessage } from "../src/runtime/rpc.ts";
import type { BotManifest } from "../src/types.ts";
import { event, testCluster } from "./storage-helpers.ts";
import { until } from "./discord/fakes.ts";

/** A real dispatcher and SQLite/Postgres, with only guest execution scripted so its queue can be held exactly. */
async function fixture(t: TestContext) {
  const cluster = await testCluster();
  const node = await cluster.node("ui-dispatch");
  const bot = "ui-dispatch", owner = "300000000000000001";
  await node.db.query("insert into users (id, name) values ($1, 'Ana')", [owner]);
  await node.db.query("insert into discord_bots (bot, name) values ($1, 'ui-test')", [bot]);
  const { rows: [{ preview_generation: generation }] } = await node.db.query<{ preview_generation: number }>(
    "insert into app_bots (bot, owner) values ($1, $2) returning preview_generation", [bot, owner]);
  await node.db.query("insert into preview_copies (bot, guild) values ($1, null)", [bot]);
  const directory = new MemoryBotDirectory();
  await directory.upsertBot({ id: bot, name: "ui-test" });
  let executed = 0;
  let afterWrite: (() => Promise<void>) | undefined;
  const guests = new Set<Rpc>();
  const pool: CodeExecutor = {
    open(): Guest {
      let listen: (message: unknown) => void = () => {};
      const rpc = new Rpc(message => listen(message));
      guests.add(rpc);
      rpc.handler = async (method) => {
        if (method !== "execute") throw new Error(`Unexpected guest method ${method}`);
        executed++;
        await rpc.request("tool", { name: "sql_exec", args: { sql: "update count set n = n + 1", params: [] } });
        await afterWrite?.();
        return { output: [JSON.stringify({ ok: true, handled: true, result: 1 })], truncated: false, returned: { index: 0, json: true, truncated: false } };
      };
      return { dispatched: true, send: (message: WireMessage) => void rpc.receive(message), listen: callback => { listen = callback; }, end: () => { guests.delete(rpc); rpc.close(); } };
    },
    close: () => { for (const rpc of guests) rpc.close("test fixture closed"); guests.clear(); },
  };
  const dispatcher = new Dispatcher({ node: node.name, db: node.db, store: node.store, versions: new Versions(node.db),
    outbound: new Outbound(), ai: {} as DispatcherOptions["ai"], schedules: {} as DispatcherOptions["schedules"],
    discord: { directory, applicationId: "500000000000000001", rest: {} as DispatcherOptions["discord"]["rest"], limiter: new SendLimiter() },
    internalSecret: "test", pool,
  });
  const database = await node.store.open(previewStore(bot, generation));
  t.after(async () => { pool.close?.(); database.abortEvent(); node.ownership.stop(); await node.store.close(); });
  await event(database, async () => {
    await database.exec("create table count (id integer primary key, n integer)");
    await database.exec("insert into count values (1, 0)");
  });
  const manifest: BotManifest = { rpc: { increment: { scope: "bot", effect: "write", input: { type: "null" }, output: { type: "integer" } } } };
  const descriptor = async (): Promise<PreviewRequest> => {
    const id = randomUUID();
    const selection = await previewCopySelection(node.db, owner, bot);
    await node.db.query(`insert into bot_ui_previews
      (id, bot, owner, generation, guild, source_hash, contract_hash, grant_hash, nonce, copy_selection, artifact, script, manifest, expires_at)
      values ($1,$2,$3,$4,null,'source','contract',$1,$1,$5,'{}','test script',$6,now()+interval '15 minutes')`,
    [id, bot, owner, generation, JSON.stringify(selection), JSON.stringify(manifest)]);
    return { bot, owner, store: previewStore(bot, generation), script: "test script", manifest,
      preview: { generation, code: "draft", actor: "person" }, ui: { id, generation, deadline: Date.now() + 30_000 },
      event: { kind: "rpc", bot, guild: null, channel: null, user: { id: owner, name: "Ana" }, caller: { id: owner, name: "Ana", isOwner: true },
        method: "increment", args: null, requestId: id, at: Date.now() },
    };
  };
  const count = async () => (await event(database, async () => database.query("select n from count"))).result[0]!.n;
  return { node, bot, database, dispatcher, descriptor, count, executed: () => executed, afterWrite: (callback: () => Promise<void>) => { afterWrite = callback; } };
}

async function within<T>(pending: Promise<T>, stage: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([pending, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out ${stage}`)), 5000); })]); }
  finally { clearTimeout(timer); }
}

function endedBefore(stage: string, pending: Promise<PreviewResult>): Promise<never> {
  return pending.then(result => { throw new Error(`UI run ended before ${stage}: ${JSON.stringify(result.outcome)}`); });
}

test("queued UI calls recheck deadline, reset and copied-server selection before running guest code", { timeout: 30_000 }, async t => {
  for (const change of ["deadline", "reset", "copy"] as const) await t.test(change, async subtest => {
    const f = await fixture(subtest);
    const request = await f.descriptor();
    await f.database.beginEvent();
    const pending = f.dispatcher.preview(request);
    try {
      await within(Promise.race([until(() => f.database.queued === 2), endedBefore("queueing", pending)]), "waiting for the UI queue");
      if (change === "deadline") request.ui!.deadline = Date.now() - 1;
      else if (change === "reset") await f.node.db.query("update app_bots set preview_generation = preview_generation + 1 where bot = $1", [f.bot]);
      else await f.node.db.query("update preview_copies set guild = '100000000000000002' where bot = $1", [f.bot]);
      f.database.abortEvent();
      const result = await within(pending, "finishing the queued UI call");
      assert.equal(result.outcome.ok, false);
      assert.match(result.outcome.error!, /expired|context changed/);
      assert.equal(f.executed(), 0);
      assert.equal(await f.count(), 0);
    } finally { f.database.abortEvent(); void pending.catch(() => {}); }
  });
});

test("UI context changes after code executes still abort its SQLite writes before durable append", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const request = await f.descriptor();
  let written!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { written = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  f.afterWrite(async () => { written(); await held; });
  const pending = f.dispatcher.preview(request);
  try {
    await within(Promise.race([started, endedBefore("the SQL checkpoint", pending)]), "waiting for the SQL checkpoint");
    await f.node.db.query("update app_bots set preview_generation = preview_generation + 1 where bot = $1", [f.bot]);
    release();
    const result = await within(pending, "finishing the invalidated UI call");
    assert.equal(f.executed(), 1);
    assert.equal(result.outcome.ok, false);
    assert.match(result.outcome.error!, /not saved.*context changed/);
    assert.equal(await f.count(), 0);
  } finally { release(); f.database.abortEvent(); void pending.catch(() => {}); }
});

test("a current pinned UI call commits once, and forged copied data never executes", { timeout: 15_000 }, async t => {
  const f = await fixture(t);
  const valid = await f.descriptor();
  const result = await within(f.dispatcher.preview(valid), "finishing the current UI call");
  assert.equal(result.outcome.ok, true, result.outcome.error);
  assert.equal(await f.count(), 1);
  const forged = await f.descriptor();
  forged.copied = { source: { kind: "made-up", chosen: true }, copy: null };
  assert.equal((await within(f.dispatcher.preview(forged), "refusing forged copied data")).outcome.ok, false);
  assert.equal(f.executed(), 1);
});
