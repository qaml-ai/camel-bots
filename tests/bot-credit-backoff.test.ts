// A bot camelRun refused for credit (src/app/credits.ts, bot_credit_out): its AI calls (ctx.ai, images, transcription,
// decide past its own allowance, agent sends) are refused here with camelRun's words until the UTC day ends or its
// owner's credit changes (a grant, a positive adjustment, their allowances), never asking camelRun again meanwhile.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { CamelRunAi } from "../src/app/ai.ts";
import { EndUserCredits, botCreditNow, creditResumed, noteCreditRefusal } from "../src/app/credits.ts";
import { BotAgents, dailyLimit } from "../src/app/agents.ts";
import type { Versions } from "../src/app/versions.ts";
import type { BotEvent, BotManifest } from "../src/types.ts";
import { migrate } from "../src/db.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";

const camelRun = await fakeCamelRun();
const { pool } = await testDatabase();
const db = pool();
await migrate(db);
after(() => camelRun.close());

const credits = new EndUserCredits({ db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, builderDailyUsd: 10, botDailyUsd: 1, triageDailyUsd: 10 });
const quiet = async <T>(work: () => Promise<T>): Promise<T> => {
  const [errors, logs] = [console.error, console.log];
  console.error = () => {};
  console.log = () => {};
  try { return await work(); } finally { [console.error, console.log] = [errors, logs]; }
};
/** Changes of credit made a minute ago: refusals now may mark bots (one just made would keep them from it, rightly). */
const settle = () => db.query("update credit_resumed set at = at - interval '1 minute'");
const refusal = (bucket: string, words: string, endUser = "ana", reason = "balance") => ({ status: 402, code: "END_USER_CREDIT", bucket, endUser, reason, message: words });
const OUT = "This end user is out of credit: the free $1.00 for \"bot:b1\" today is used up, and their balance is $0.00";
const out = async (bot: string, at = Date.now()) => (await botCreditNow(db, bot, at)).out;

await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
await db.query("insert into app_bots (bot, owner) values ('b1', 'ana'), ('b2', 'ana'), ('b3', 'bo')");

test("marked only when nothing is left of the bot's own bucket, for the UTC day the call began", async () => {
  const now = Date.now();
  // Room for a smaller call, another bucket, or no credit refusal at all: no mark.
  await noteCreditRefusal(db, "b1", now, refusal("bot:b1", "This end user has too little credit left for this call: $0.04 is left of the free $1.00 for \"bot:b1\" today, and their balance is $0.00"));
  await noteCreditRefusal(db, "b1", now, refusal("decide:b1", OUT));
  await noteCreditRefusal(db, "b1", now, { status: 402, code: "SPEND_LIMIT", message: OUT });
  assert.equal(await out("b1"), false);
  // Out of credit: the bot is out today, the owner's other bots are not, and tomorrow it isn't.
  await quiet(() => noteCreditRefusal(db, "b1", now, refusal("bot:b1", OUT)));
  assert.equal(await out("b1"), true);
  assert.equal(await out("b2"), false);
  assert.equal(await out("b1", now + 86_400_000), false);
  // Out of credit with a balance above zero: calls in flight held it, and give back what they don't spend: no mark.
  // camelRun's words without a balance (another wording) mark nothing either.
  await noteCreditRefusal(db, "b2", now, refusal("bot:b2", "This end user is out of credit: the free $1.00 for \"bot:b2\" today is used up, and their balance is $1.20"));
  await noteCreditRefusal(db, "b2", now, refusal("bot:b2", "This end user is out of credit"));
  assert.equal(await out("b2"), false);
  // A balance below zero (a refund's debt) is out, as zero is.
  await quiet(() => noteCreditRefusal(db, "b2", now, refusal("bot:b2", "This end user is out of credit: the free $1.00 for \"bot:b2\" today is used up, and their balance is -$0.04")));
  assert.equal(await out("b2"), true);
  await creditResumed(db, "ana");
  await db.query("update credit_resumed set at = at - interval '1 minute'");
  // A paid limit (no words of a balance) marks too; a run stopped mid-way (no bucket named) by its words.
  await quiet(() => noteCreditRefusal(db, "b3", now, { status: 402, code: "END_USER_CREDIT", bucket: "bot:b3", reason: "daily_limit", message: "This end user reached their daily credit limit of $5.00" }));
  await quiet(() => noteCreditRefusal(db, "b2", now, { code: "end_user_credit", reason: "balance", message: OUT }));
  assert.deepEqual([await out("b3"), await out("b2")], [true, true]);
  await creditResumed(db, "*");
});

test("a change of the owner's credit takes the mark off, and a refusal of a call begun before it puts none on", async () => {
  await settle();
  const before = Date.now();
  await quiet(() => noteCreditRefusal(db, "b1", before, refusal("bot:b1", OUT)));
  await quiet(() => noteCreditRefusal(db, "b3", before, refusal("bot:b3", OUT, "bo")));
  await creditResumed(db, "ana");
  assert.deepEqual([await out("b1"), await out("b3")], [false, true], "only Ana's bots");
  // camelRun answered a call begun before Ana's credit changed: maybe from the credit as it was, so no mark.
  await noteCreditRefusal(db, "b1", before, refusal("bot:b1", OUT));
  assert.equal(await out("b1"), false);
  // One begun after it does.
  await quiet(() => noteCreditRefusal(db, "b1", Date.now() + 2_000, refusal("bot:b1", OUT)));
  assert.equal(await out("b1"), true);
  // A node starting (the tenant's allowances may be new): every bot.
  await creditResumed(db, "*");
  assert.deepEqual([await out("b1"), await out("b3")], [false, false]);
});

test("ctx.ai, images, transcription and decide: refused here in camelRun's words once out, until a grant", async () => {
  await credits.configure();
  await settle();
  camelRun.settings.runCostUsd = 0.6;
  camelRun.credits.runMs = 0;
  camelRun.endUser("ana").spent["bot:b2"] = 1_000_000;
  camelRun.endUser("ana").spent["decide:b2"] = 250_000;
  const ai = new CamelRunAi({ db, url: camelRun.url, apiKey: camelRun.apiKey, dailyUsd: 1 });
  const used = { message: dailyLimit(1), limit: "day" };

  // The first image asks camelRun, which refuses it; the bot is out from then.
  const images = camelRun.images.length;
  await assert.rejects(quiet(() => ai.image("b2", { prompt: "a camel" })), used);
  assert.equal(camelRun.images.length, images + 1);
  assert.equal(await out("b2"), true);

  // Every AI call of the bot is refused the same way, none sent to camelRun.
  const [runs, decisions] = [camelRun.runs.length, camelRun.decisions.length];
  for (let i = 0; i < 5; i++) await assert.rejects(quiet(() => ai.image("b2", { prompt: "again" })), used);
  await assert.rejects(quiet(() => ai.run("b2", { prompt: "hi" })), used);
  await assert.rejects(quiet(() => ai.transcribe("b2", { url: "https://cdn.discordapp.com/a.ogg" })), used);
  // decide: its own allowance (used up here) is still asked, once a day; the bot's wallet is not.
  await assert.rejects(quiet(() => ai.decide("b2", { state: { text: "x" }, questions: { ok: { type: "noul" } } } as never)), used);
  assert.deepEqual([camelRun.images.length, camelRun.runs.length, camelRun.decisions.length], [images + 1, runs, decisions + 1]);
  // Another bot of the same owner has its own day.
  assert.deepEqual(await ai.run("b1", { prompt: "hi" }), { text: "answered: hi" });

  // Credits bought: the bot spends again at once (camelRun takes it, from the balance).
  await credits.grant("ana", { amount: 5_000_000, key: "backoff-test-pack" });
  assert.equal(await out("b2"), false);
  assert.ok((await ai.image("b2", { prompt: "a camel" })).data.byteLength > 0);
  assert.equal(camelRun.images.length, images + 2);
});

test("agent sends: refused before the turn is recorded, in the day's words, until the owner's allowances change", async () => {
  await settle();
  const manifest = { agents: { helper: { instructions: "Answer briefly." } } } as unknown as BotManifest;
  const agents = new BotAgents({
    db, camelRun: { url: camelRun.url, apiKey: camelRun.apiKey }, versions: { released: async () => ({ manifest }) } as unknown as Versions,
    node: "backoff", dailyUsd: 1,
  } as ConstructorParameters<typeof BotAgents>[0]);
  const event = { kind: "schedule", bot: "b3", at: Date.now(), guild: null, channel: null, user: null } as unknown as BotEvent;
  const send = () => agents.send({ bot: "b3", event, name: null, key: "k", text: "hello", options: {} });
  camelRun.endUser("bo").spent["bot:b3"] = 1_000_000;
  await assert.rejects(quiet(send), { message: dailyLimit(1), limit: "day" });
  assert.equal(await out("b3"), true);
  const prompts = () => [...camelRun.agents.values()].reduce((total, agent) => total + agent.prompts.length, 0);
  const asked = prompts();
  await assert.rejects(quiet(send), { message: dailyLimit(1), limit: "day" });
  assert.equal(prompts(), asked, "not sent to camelRun");
  assert.equal((await db.query("select count(*)::int as n from bot_agent_turns where bot = 'b3'")).rows[0].n, 0);
  // The team gives Bo a bigger budget: their allowances change, and the bot is let through to camelRun again.
  await db.query("update users set ai_daily_usd = 5 where id = 'bo'");
  await credits.applyAllowances("bo");
  assert.equal(await out("b3"), false);
  await send();
  assert.equal(prompts(), asked + 1);
});


test("guest and owner refusals stay separate, and buying credit resumes only the owner's bucket", async () => {
  await creditResumed(db, "*");
  await settle();
  const now = Date.now();
  await noteCreditRefusal(db, "b1", now, refusal("guest:b1", "This end user is out of credit: their balance is $10.00"), "guest:b1");
  assert.equal(await out("b1"), false);
  assert.equal((await botCreditNow(db, "b1", now, "guest:b1")).out, true);
  await creditResumed(db, "ana");
  assert.equal((await botCreditNow(db, "b1", now, "guest:b1")).out, true);
  await creditResumed(db, "*");
  await settle();
  await noteCreditRefusal(db, "b1", Date.now(), refusal("bot:b1", OUT));
  assert.equal(await out("b1"), true);
  assert.equal((await botCreditNow(db, "b1", Date.now(), "guest:b1")).out, false);
  await creditResumed(db, "*");
});


test("the bucket migration preserves existing owner refusals", async () => {
  const legacy = await testDatabase({ upTo: "202611092100_public_links.sql" });
  const old = legacy.pool();
  await old.query("insert into bot_credit_out (bot, subject, day) values ('legacy', 'owner', (now() at time zone 'utc')::date)");
  await migrate(old);
  assert.equal((await botCreditNow(old, "legacy")).out, true);
  assert.equal((await botCreditNow(old, "legacy", Date.now(), "guest:legacy")).out, false);
  assert.deepEqual((await old.query("select bot, bucket from bot_credit_out")).rows, [{ bot: "legacy", bucket: "bot:legacy" }]);
});
