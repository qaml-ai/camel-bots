// The economy template (templates/lib/economy, docs/templates/economy.md section 13): its catalog entry checks clean
// alone and with moderation and leveling; earning, the bus, the shop, gifts, the casino, staff changes and the balance
// rule. Run through the real runtime as a preview runs a bot (tests/template-harness.ts). Time is real: a test moves
// the clock by moving stored times back; the casino's chance is fixed by swapping lib/economy/casino/rng.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { GuildMember } from "../src/types.ts";
import { BOT, BUNDLE_BUDGET, bundleSize, checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { payout, REEL, slotsPays, slotsReturn } from "../templates/lib/economy/casino/odds.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const ADA = { id: IDS.ada, name: "Ada" }; // the test servers' owner
const BO = { id: IDS.bo, name: "Bo" };
const CY = { id: IDS.cy, name: "Cy" };
const G = IDS.guildA;
const LOG = IDS.spam;
const REQUESTS = IDS.levels;
/** The preview's test roles (src/app/preview.ts PREVIEW_ROLES). */
const MODERATOR = "100000000000000011";
const MEMBER = "100000000000000012";
const HOUR = 3_600_000, DAY = 86_400_000;

// The harness's preview host has everyone in the server, joined a month ago: these tests change that per person.
const members = new Map<string, Partial<GuildMember> | null>();
const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
const realFetchMember = host.fetchMember!;
host.fetchMember = async function (this: unknown, ...args: unknown[]) {
  const found = await realFetchMember.apply(this, args);
  const change = members.get(String(args[1]));
  return change === null ? null : { ...(found as object), ...change };
};
test.afterEach(() => members.clear());

/** The bot's files: economy (and `ids`), with test modules (lib/<id>/index.ts) composed last, and file edits. */
async function filesFor(ids: string[], probes: Record<string, string> = {}, edits: Record<string, (text: string) => string> = {}): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(ids);
  const all: Record<string, string> = { ...files, "bot.ts": botTs([...modules, ...Object.keys(probes)]) };
  for (const [id, code] of Object.entries(probes)) all[`lib/${id}/index.ts`] = code;
  for (const [path, edit] of Object.entries(edits)) all[path] = edit(all[path]!);
  return all;
}

/** A rig with core's tables made (by /help), economy's settings and the log channel set in server A. */
async function rigWith(from: string[] | Record<string, string> = ["economy"], settings: Record<string, unknown> = {}): Promise<TemplateRig> {
  const rig = await TemplateRig.start(from, pool);
  await rig.command("help");
  setEconomy(rig, { logChannel: LOG, ...settings });
  return rig;
}

/** Economy's settings in a server, merged into what is stored, as /settings stores them. */
function setEconomy(rig: TemplateRig, values: Record<string, unknown>, guild: string = G): void {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'economy'", guild);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'economy', ?) on conflict (guild, module) do update set value = excluded.value",
    guild, JSON.stringify({ ...(row ? JSON.parse(row.value) : {}), ...values }));
}

/** Casino draws fixed: rng.ts's random() gives these in turn (from the start in each event). */
const draws = (values: number[]) => ({ "lib/economy/casino/rng.ts": () => `const DRAWS = ${JSON.stringify(values)};\nlet at = 0;\nexport function random(): number { return DRAWS[at++ % DRAWS.length]!; }\n` });

/** An event the harness has no helper for (a form with selects, a command naming a bot, a DM), run as the rig runs one. */
function raw(rig: TemplateRig, event: Record<string, unknown>): Promise<Run> {
  return (rig as unknown as { run(event: unknown): Promise<Run> }).run({ bot: BOT, at: Date.now(), guild: G, channel: IDS.general, user: ADA, interaction: { id: String(Math.random()), token: "rig" }, ...event });
}

/** A form submitted from a button (its customId) on message `messageId`. */
const submit = (rig: TemplateRig, customId: string, modal: string, messageId: string, input: { fields?: Record<string, string>; selected?: Record<string, string[]>; checked?: Record<string, boolean>; user?: { id: string; name: string } }) =>
  raw(rig, { kind: "interaction", customId, modal, message: { id: messageId }, fields: input.fields ?? {}, ...(input.selected ? { selected: input.selected } : {}), ...(input.checked ? { checked: input.checked } : {}), user: input.user ?? ADA });

const ok = (run: Run) => { assert.equal(run.outcome.ok, true, run.outcome.error); return run; };
/** The text of a run's last reply, send or edit. */
const said = (run: Run) => textOf(lastMessage(ok(run)));
const isPrivate = (run: Run) => (lastMessage(run) as { ephemeral?: boolean } | undefined)?.ephemeral === true;
const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const sentTo = (run: Run, channel: string) => calls(run, "send").filter(call => call.args[0] === channel).map(call => (typeof call.args[1] === "string" ? call.args[1] : textOf(call.args[1])));
/** Economy's SQL statements in a run (core's are its own). */
const economySql = (run: Run) => run.sql.filter(sql => /economy_/.test(sql));
const customIds = (run: Run) => components(lastMessage(run)).map(component => String(component.customId));
const idLike = (run: Run, pattern: RegExp) => customIds(run).find(id => pattern.test(id)) ?? assert.fail(`no ${pattern} in ${customIds(run).join(", ")}`);

type Member = { balance: number; earned: number; spent: number; streak: number; frozen: number; daily_at: number; chat_today: number };
const wallet = (rig: TemplateRig, user: string, guild: string = G) => rig.query<Member>("select * from economy_members where guild_id = ? and user_id = ?", guild, user)[0];
const balance = (rig: TemplateRig, user: string, guild: string = G) => wallet(rig, user, guild)?.balance ?? 0;
type DayRow = { day: number; daily: number; pay: number; work: number; works: number; chat: number; chats: number; prizes: number; wins: number; wagered: number; won: number; games: number };
const dayRows = (rig: TemplateRig, user: string) => rig.query<DayRow>("select * from economy_days where guild_id = ? and user_id = ? order by day", G, user);
const total = (rig: TemplateRig, user: string, column: keyof DayRow) => dayRows(rig, user).reduce((sum, row) => sum + row[column], 0);
const logLines = (rig: TemplateRig, user: string) => rig.query<{ kind: string; delta: number; staff_id: string | null; source: string | null; note: string | null; other_id: string | null }>(
  "select kind, delta, staff_id, source, note, other_id from economy_log where guild_id = ? and user_id = ? order by id", G, user);

/** Coins for a test, recorded as a staff gift (a log line, so the balance rule holds). */
let seeds = 0;
function fund(rig: TemplateRig, user: string, coins: number, guild: string = G): void {
  const name = [ADA, BO, CY].find(who => who.id === user)?.name ?? `Member ${user.slice(-2)}`;
  rig.exec("insert into economy_members (guild_id, user_id, name, balance) values (?, ?, ?, ?) on conflict (guild_id, user_id) do update set balance = balance + excluded.balance", guild, user, name, coins);
  rig.exec("insert into economy_log (guild_id, id, user_id, at, kind, delta, staff_id) values (?, ?, ?, ?, 'staff_give', ?, ?)", guild, -++seeds, user, Date.now(), coins, IDS.ada);
}

/** Every member's balance is their day rows plus their log lines, and none is below 0; records of nobody add to 0. */
function assertBalances(rig: TemplateRig, guild: string = G): void {
  const rows = rig.query<{ user_id: string; balance: number | null; recorded: number }>(
    `select u.user_id, m.balance,
       coalesce((select sum(daily + pay + work + chat + prizes + won - wagered) from economy_days d where d.guild_id = ? and d.user_id = u.user_id), 0)
       + coalesce((select sum(delta) from economy_log l where l.guild_id = ? and l.user_id = u.user_id), 0) as recorded
     from (select user_id from economy_members where guild_id = ? union select user_id from economy_days where guild_id = ? union select user_id from economy_log where guild_id = ? and user_id <> '*') u
     left join economy_members m on m.guild_id = ? and m.user_id = u.user_id`, guild, guild, guild, guild, guild, guild);
  for (const row of rows) {
    assert.equal(row.balance ?? 0, row.recorded, `${row.user_id}: balance ${row.balance} but the records add to ${row.recorded}`);
    assert.ok((row.balance ?? 0) >= 0, `${row.user_id}: below 0`);
  }
}

/** Move a member's stored times back by `ms` (their daily, work, chat and last game). */
const earlier = (rig: TemplateRig, user: string, ms: number) =>
  rig.exec("update economy_members set daily_at = max(0, daily_at - ?), work_at = max(0, work_at - ?), chat_at = max(0, chat_at - ?), game_at = max(0, game_at - ?) where guild_id = ? and user_id = ?", ms, ms, ms, ms, G, user);

/** Fire core's timer alarm until nothing is due within `ms` (each alarm runs what is due at its time). */
async function alarmsUntil(rig: TemplateRig, ms: number): Promise<Run[]> {
  const ran: Run[] = [];
  for (let i = 0; i < 10; i++) {
    const when = rig.alarms.get("core:timer");
    if (when === undefined || when > Date.now() + ms) break;
    ran.push(ok((await rig.alarm())!));
  }
  return ran;
}

/** A bot of these modules with every export of lib/core kept, bundled: its bytes (as tests/templates.test.ts measures). */
async function withAllOfCore(ids: string[]): Promise<number> {
  const { files } = await assembleTemplate(ids);
  const bot = `${files["bot.ts"]}\nimport * as allOfCore from "./lib/core/index.ts";\nexport const keepAllOfCore = allOfCore;\n`;
  return (await bundleSize({ ...files, "bot.ts": bot }, pool)).bytes;
}

test("the catalog entry checks clean, alone and with moderation and leveling: no problems, no warnings; its size and typecheck time", { skip, timeout: 180_000 }, async () => {
  const own = (await withAllOfCore(["economy"])) - (await withAllOfCore([]));
  console.log(JSON.stringify({ module: "economy", ownBytes: own, target: BUNDLE_BUDGET.target("economy"), ceiling: BUNDLE_BUDGET.module("economy") }));
  assert.ok(own <= BUNDLE_BUDGET.module("economy"));
  const core = (await checkBot((await assembleTemplate([])).files, { pool })).bundleBytes;
  for (const ids of [["economy"], ["moderation", "leveling", "economy"]]) {
    const { files, problems, modules } = await assembleTemplate(ids);
    assert.deepEqual(problems, []);
    assert.equal(modules.at(-1), "economy", "economy comes after moderation (its STOP) and leveling");
    const checked = await checkBot(files, { pool });
    assert.deepEqual(checked.problems, [], `${ids}: problems`);
    assert.deepEqual(checked.warnings, [], `${ids}: warnings`);
    assert.ok(checked.commands!.characters <= checked.commands!.limits.characters);
    console.log(JSON.stringify({ template: ids.join("+"), files: Object.keys(files).length, sourceBytes: checked.sourceBytes, bundleBytes: checked.bundleBytes, ownBytes: checked.bundleBytes - core, typecheckMs: checked.typecheckMs, commands: checked.commands }));
  }
});

test("daily: a first claim with its tip, not twice in 20 hours; the streak grows, caps and breaks; role pay; the multiplier and a boost (scenarios 1-4)", { skip, timeout: 90_000 }, async () => {
  const rig = await rigWith();
  try {
    const first = ok(await rig.command("daily", {}, { user: BO }));
    assert.match(said(first), /^☀️ You got \*\*🪙 100\*\* for your daily\.\n-# 🪙 100 daily\. Next daily <t:\d+:R>\.\n-# You also earn coins by chatting and with \/work\. See them with \/balance\.$/);
    assert.equal(isPrivate(first), false);
    assert.deepEqual([balance(rig, IDS.bo), wallet(rig, IDS.bo)!.streak, total(rig, IDS.bo, "daily")], [100, 1, 100]);
    const again = await rig.command("daily", {}, { user: BO });
    assert.match(said(again), /^You already got today's daily\. The next one is ready <t:\d+:R>\.$/);
    assert.ok(isPrivate(again));
    assert.equal(balance(rig, IDS.bo), 100);
    earlier(rig, IDS.bo, 21 * HOUR);
    const second = ok(await rig.command("daily", {}, { user: BO }));
    assert.match(said(second), /You got \*\*🪙 110\*\* for your daily\. That's 2 days in a row\.\n-# 🪙 100 daily, 🪙 10 streak\. Next daily/);
    assert.doesNotMatch(said(second), /You also earn/, "the tip is said once");

    // A 4-day streak claimed 30 h ago pays 140; one claimed 49 h ago starts again; the bonus stops growing at streakMax.
    rig.exec("update economy_members set streak = 4, daily_at = ? where guild_id = ? and user_id = ?", Date.now() - 30 * HOUR, G, IDS.bo);
    assert.match(said(await rig.command("daily", {}, { user: BO })), /🪙 140\*\* for your daily\. That's 5 days in a row/);
    rig.exec("update economy_members set streak = 6, daily_at = ? where guild_id = ? and user_id = ?", Date.now() - 49 * HOUR, G, IDS.bo);
    const broke = said(await rig.command("daily", {}, { user: BO }));
    assert.match(broke, /🪙 100\*\* for your daily\.\nYour 6-day streak ended, so it starts again today\.\n-# 🪙 100 daily\./);
    assert.equal(wallet(rig, IDS.bo)!.streak, 1);
    rig.exec("update economy_members set streak = 14, daily_at = ? where guild_id = ? and user_id = ?", Date.now() - 25 * HOUR, G, IDS.bo);
    assert.match(said(await rig.command("daily", {}, { user: BO })), /🪙 200\*\* for your daily\. That's 15 days in a row\.\n-# 🪙 100 daily, 🪙 100 streak\./);
    const keep = said(await rig.command("daily", {}, { user: BO }));
    assert.match(keep, /Claim it before <t:\d+:f> to keep your 15-day streak\./);

    // Role pay: @Member 250 and @Moderator 100 add up for someone with both; nobody else's roles are read for nothing.
    rig.exec("insert into economy_pay (guild_id, role_id, amount) values (?, ?, 250), (?, ?, 100)", G, MEMBER, G, MODERATOR);
    rig.roles.set(IDS.cy, new Set([MEMBER, MODERATOR]));
    const paid = await rig.command("daily", {}, { user: CY });
    assert.match(said(paid), new RegExp(`🪙 450\\*\\* for your daily\\.\\n-# 🪙 100 daily, 🪙 250 from <@&${MEMBER}>, 🪙 100 from <@&${MODERATOR}>\\.`));
    assert.deepEqual(dayRows(rig, IDS.cy).map(row => [row.daily, row.pay]), [[100, 350]]);
    assert.match(said(await rig.command("daily", {}, { user: ADA })), /🪙 100\*\* for your daily/, "no roles, no role pay");
    const elsewhere = ok(await rig.command("daily", {}, { user: BO, guild: IDS.guildB }));
    assert.deepEqual(calls(elsewhere, "fetchMember"), [], "a server with no role pay reads nobody's roles");

    // The multiplier, then a 3× boost from the staff card (it replaces the multiplier), then its end.
    setEconomy(rig, { multiplier: 2 });
    earlier(rig, IDS.ada, 21 * HOUR);
    assert.match(said(await rig.command("daily", {}, { user: ADA })), /🪙 220\*\* for your daily\. That's 2 days in a row\.\n-# 🪙 100 daily, 🪙 10 streak\. 2× coins\./);
    const card = ok(await rig.command("manage"));
    const boosted = await submit(rig, "economy:m:boost", "economy-boost", rig.lastMessageId(card), { fields: { x: "3", length: "48h" } });
    assert.match(said(boosted), /^🔥 3× coins until <t:\d+:f>\. Daily, work, chat and role pay count 3 times\./);
    assert.deepEqual(sentTo(boosted, LOG).length, 1);
    rig.exec("update economy_members set daily_at = 0, streak = 0 where guild_id = ?", G);
    assert.match(said(await rig.command("daily", {}, { user: ADA })), /🪙 300\*\* for your daily\.\n-# 🪙 100 daily\. 🔥 3× boost\./);
    const ended = await alarmsUntil(rig, 49 * HOUR);
    assert.ok(ended.some(run => sentTo(run, LOG).some(text => /The 3× coin boost ended/.test(text))), "the log channel says the boost ended");
    rig.exec("update economy_members set daily_at = 0, streak = 0 where guild_id = ?", G);
    assert.match(said(await rig.command("daily", {}, { user: ADA })), /🪙 200\*\* for your daily\.\n-# 🪙 100 daily\. 2× coins\./);
    // A boost whose timer never fired counts only until its end.
    setEconomy(rig, { boostX: 3, boostUntil: Date.now() - 1_000 });
    rig.exec("update economy_members set daily_at = 0, streak = 0 where guild_id = ?", G);
    assert.match(said(await rig.command("daily", {}, { user: ADA })), /🪙 200\*\* for your daily/);
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("work: Odd jobs pay 30 to 70 once an hour; a job's role picks the best job; AI writes a new job's lines once (scenario 5)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const worked = ok(await rig.command("work", {}, { user: BO }));
    const pay = Number(/earned \*\*🪙 (\d+)\*\*|got \*\*🪙 (\d+)\*\*/.exec(said(worked))?.slice(1).find(Boolean));
    assert.ok(pay >= 30 && pay <= 70, said(worked));
    assert.match(said(worked), /^💼 You .+\n-# Odd jobs\. Next shift <t:\d+:R>\.$/);
    assert.deepEqual(dayRows(rig, IDS.bo).map(row => [row.work, row.works]), [[pay, 1]]);
    const resting = await rig.command("work", {}, { user: BO });
    assert.match(said(resting), /^You're still resting\. Your next shift starts <t:\d+:R>\.$/);
    assert.ok(isPrivate(resting));
    assert.equal(balance(rig, IDS.bo), pay);

    // A job for @Moderator, its lines written by AI (once, as it's made).
    let asked = 0;
    rig.ai = async () => { asked++; return { text: "", json: { lines: ["You patrolled downtown and earned {coins}.", "no pay here"] } }; };
    const card = ok(await rig.command("manage"));
    const jobs = ok(await rig.click("economy:m:jobs", { messageId: rig.lastMessageId(card) }));
    assert.match(said(jobs), /## Jobs/);
    const made = await submit(rig, "economy:mj:new", "economy-job", rig.lastMessageId(card), { fields: { name: "Police", min: "100", max: "150", lines: "" }, selected: { role: [MODERATOR] } });
    assert.match(said(made), /^> Saved Police\. What they do: You patrolled downtown and earned \{coins\}\.\n## Jobs\n[^\n]+\n\*\*Police\*\* · 🪙 100 to 🪙 150 · needs <@&100000000000000011> · 1 line/);
    assert.equal(asked, 1);
    rig.roles.set(IDS.bo, new Set([MODERATOR]));
    earlier(rig, IDS.bo, 2 * HOUR);
    const police = said(await rig.command("work", {}, { user: BO }));
    assert.match(police, /^💼 You patrolled downtown and earned \*\*🪙 1[0-5]\d\*\*\.\n-# Police\./);
    assert.match(said(await rig.command("work", {}, { user: CY })), /\n-# Odd jobs\./, "without the role: Odd jobs");
    assert.equal(asked, 1, "the lines were written once");
    // The select changes a job (empty fields keep what it had); none as its name deletes it.
    const changed = await raw(rig, { kind: "interaction", customId: "economy:mj:pick", modal: "economy-job", values: ["1"], message: { id: rig.lastMessageId(card) }, fields: { name: "", min: "", max: "200", lines: "" } });
    assert.match(said(changed), /\*\*Police\*\* · 🪙 100 to 🪙 200 · needs/);
    assert.equal(asked, 1, "kept lines aren't written again");
    const gone = await raw(rig, { kind: "interaction", customId: "economy:mj:pick", modal: "economy-job", values: ["1"], message: { id: rig.lastMessageId(card) }, fields: { name: "none" } });
    assert.match(said(gone), /^> Deleted Police\./);
    assert.deepEqual(rig.query("select * from economy_jobs"), []);
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("chat coins: once a minute, not for repeats, up to the day's cap; never bots, DMs or no-coin channels; one statement unpaid, two paid (scenarios 6-7)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["economy"], { noCoinChannels: [IDS.spam] });
  try {
    const paid = ok(await rig.message("hello there", { user: BO }));
    const first = balance(rig, IDS.bo);
    assert.ok(first >= 1 && first <= 5);
    assert.deepEqual(dayRows(rig, IDS.bo).map(row => [row.chat, row.chats]), [[first, 1]]);
    assert.equal(economySql(paid).length, 2, "a paid message: the upsert and its day row");
    assert.deepEqual(paid.calls, [], "no Discord call");
    assert.deepEqual(paid.actions, [], "nothing is said");
    const soon = ok(await rig.message("and again", { user: BO }));
    assert.equal(balance(rig, IDS.bo), first, "within the cooldown");
    assert.equal(economySql(soon).length, 1, "an unpaid message: one statement");
    assert.deepEqual(soon.calls, []);
    earlier(rig, IDS.bo, 61_000);
    ok(await rig.message("something new", { user: BO }));
    const second = balance(rig, IDS.bo);
    assert.ok(second > first);
    earlier(rig, IDS.bo, 61_000);
    ok(await rig.message("something   NEW", { user: BO }));
    assert.equal(balance(rig, IDS.bo), second, "the same words as the last paid message");
    rig.exec("update economy_members set chat_today = 200 where guild_id = ? and user_id = ?", G, IDS.bo);
    earlier(rig, IDS.bo, 61_000);
    ok(await rig.message("over the cap now", { user: BO }));
    assert.equal(balance(rig, IDS.bo), second, "the day's cap");

    for (const run of [
      await rig.message("a bot talking", { user: CY, fromBot: true }),
      await rig.message("in the spam channel", { user: CY, channel: IDS.spam }),
      await rig.message("hey", { user: CY }),
      await raw(rig, { kind: "message", guild: null, user: CY, message: { id: "900000000000000001", content: "a direct message", mentionsBot: true } }),
    ]) ok(run);
    assert.equal(balance(rig, IDS.cy), 0, "bots, no-coin channels, short messages and DMs earn nothing");
    ok(await rig.message("for another camel bot", { user: CY, forOtherBot: true }));
    assert.ok(balance(rig, IDS.cy) > 0, "a person talking to another camel bot still earns");
    setEconomy(rig, { chatCoins: false });
    earlier(rig, IDS.cy, 61_000);
    const off = ok(await rig.message("coins are off", { user: CY }));
    assert.deepEqual(economySql(off), [], "chat coins off: no query");
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("a message moderation deletes earns no coins: moderation comes first and STOPs it (scenario 8)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "economy"]);
  try {
    rig.exec("insert into core_settings (guild, module, value) values (?, 'moderation', ?)", G, JSON.stringify({ timeoutAt: 0, kickAt: 0, blockedWords: "darn, heck" }));
    const removed = ok(await rig.message("oh h3cccck no", { user: BO }));
    assert.equal(calls(removed, "deleteMessage").length, 1);
    assert.equal(balance(rig, IDS.bo), 0);
    ok(await rig.message("a clean message", { user: BO }));
    assert.ok(balance(rig, IDS.bo) > 0);
  } finally {
    rig.close();
  }
});

// A test module on the bus: `probe emit` emits any event and answers what the listeners said; its tickets:open
// listener opens a ticket for Bo and refuses Cy.
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  migrations: ["create table if not exists probe_seen (n integer primary key, data text not null)"],
  manifest: { commands: [{ name: "emit", group: "probe", description: "Emit an event", options: [{ name: "event", description: "Its name", type: "string", required: true }, { name: "data", description: "Its data", type: "string", required: true }] }] },
  async command(event, ctx, core) {
    const answers = await core.emit(String(event.options.event), { guild: event.guild, ...JSON.parse(String(event.options.data)) });
    await ctx.reply({ content: JSON.stringify(answers), ephemeral: true });
  },
  on: {
    "tickets:open": async (data, ctx) => {
      await ctx.sql.exec("insert into probe_seen (data) values (?)", JSON.stringify(data));
      return data.user.id === "${IDS.cy}" ? { refused: "You have a ticket open already." } : { opened: { number: 7, channel: "200000000000000099" } };
    },
  },
});`;
const emit = async (rig: TemplateRig, event: string, data: object): Promise<unknown[]> => JSON.parse(said(await rig.command("emit", { event, data: JSON.stringify(data) })));

test("the bus: trivia points and level-ups become prizes; economy:reward and economy:charge answer; a noted prize is a log line (scenario 9)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(await filesFor(["economy"], { probe: PROBE }));
  try {
    const points = (user: string, points: number, reason: string, players: number) => emit(rig, "trivia:points", { user, name: "Bo", points, reason, players, rank: 1 });
    assert.deepEqual(await points(IDS.bo, 250, "round", 2), [], "nothing to answer");
    assert.equal(total(rig, IDS.bo, "prizes"), 25);
    await points(IDS.bo, 250, "round", 1);
    assert.equal(total(rig, IDS.bo, "prizes"), 25, "a round of one pays nothing");
    await points(IDS.bo, 130, "daily", 1);
    assert.equal(total(rig, IDS.bo, "prizes"), 38, "a daily answer always pays");
    setEconomy(rig, { boostX: 2, boostUntil: Date.now() + HOUR, multiplier: 3 });
    await points(IDS.bo, 250, "round", 3);
    assert.equal(total(rig, IDS.bo, "prizes"), 63, "prizes aren't multiplied");
    await emit(rig, "leveling:level-up", { user: IDS.cy, name: "Cy", level: 5, from: 4 });
    assert.equal(total(rig, IDS.cy, "prizes"), 500);
    assert.deepEqual(logLines(rig, IDS.cy), [], "a prize without a note is a day total");

    assert.deepEqual(await emit(rig, "economy:reward", { user: IDS.cy, name: "Cy", amount: 140, from: "collecting", note: "Recycled 14 extras" }), [{ balance: 640 }]);
    assert.deepEqual(logLines(rig, IDS.cy).map(line => [line.kind, line.delta, line.source, line.note]), [["reward", 140, "collecting", "Recycled 14 extras"]]);
    assert.equal(total(rig, IDS.cy, "prizes"), 500, "a noted prize is in the log, not the day row");
    assert.match(said(await rig.command("coin-history", {}, { user: CY })), /<t:\d+:R> Got 🪙 140 from collecting\. "Recycled 14 extras"/);
    assert.match(said(await rig.click("economy:top:week:0", { user: CY })), /1\. \*\*Cy\*\* · 🪙 640\n2\. \*\*Bo\*\* · 🪙 63/, "the weekly board counts both kinds of prize");
    assert.deepEqual(await emit(rig, "economy:reward", { user: IDS.cy, name: "Cy", amount: -5, from: "custom" }), [], "a bad amount isn't paid");

    fund(rig, IDS.ada, 200);
    assert.deepEqual(await emit(rig, "economy:charge", { user: IDS.ada, name: "Ada", amount: 300, from: "giveaways" }), [{ ok: false, text: "You need 🪙 100 more." }]);
    assert.equal(balance(rig, IDS.ada), 200);
    fund(rig, IDS.ada, 300);
    assert.deepEqual(await emit(rig, "economy:charge", { user: IDS.ada, name: "Ada", amount: 300, from: "giveaways", note: "Entry" }), [{ ok: true, balance: 200 }]);
    rig.exec("update economy_members set frozen = 1 where guild_id = ? and user_id = ?", G, IDS.ada);
    assert.deepEqual(await emit(rig, "economy:charge", { user: IDS.ada, name: "Ada", amount: 10, from: "giveaways" }), [{ ok: false, text: "Staff froze your coins, so you can't spend them." }]);
    assert.equal(balance(rig, IDS.ada), 200);
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

/** Open the shop as `user`, press Buy on `item` (by name) and, unless `confirm` is false, the confirm's Buy. */
async function buy(rig: TemplateRig, user: { id: string; name: string }, name: string, confirm = true): Promise<{ id: string; confirm: Run; done?: Run }> {
  const shop = ok(await rig.command("shop", {}, { user }));
  const id = rig.lastMessageId(shop);
  const itemId = rig.query<{ id: number }>("select id from economy_items where guild_id = ? and name = ? and deleted = 0", G, name)[0]!.id;
  const asked = ok(await rig.click(`economy:buy:${itemId}`, { messageId: id, user }));
  if (!confirm) return { id, confirm: asked };
  return { id, confirm: asked, done: ok(await rig.click(idLike(asked, /^economy:ok:/), { messageId: id, user })) };
}
/** A shop item put in by hand (ids from 100, out of the counter's way). */
const item = (rig: TemplateRig, id: number, name: string, price: number, more: { stock?: number; needs?: string; role?: string; tell?: boolean } = {}) =>
  rig.exec("insert into economy_items (guild_id, id, name, price, stock, needs_role, role_id, tell_staff, created_by) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    G, id, name, price, more.stock ?? null, more.needs ?? null, more.role ?? null, more.tell ? 1 : 0, IDS.ada);
const held = (rig: TemplateRig, user: string, itemId: number) => rig.query<{ qty: number }>("select qty from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", G, user, itemId)[0]?.qty ?? 0;

test("the shop on day one: two collectibles; staff delete them for good; members keep what they bought, by name (scenarios 10, 20)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const shop = await rig.command("shop", {}, { user: BO });
    assert.ok(isPrivate(shop));
    assert.match(said(shop), /^## 🛒 Shop\nYou have 🪙 0\.\n\*\*🎖️ Medal\*\* · 🪙 5,000\nA medal for your balance card\. One each\. You need 🪙 5,000 more\.\nBuy\n\*\*🏆 Golden trophy\*\* · 🪙 25,000\nA trophy for your balance card\. One each\. You need 🪙 25,000 more\.\nBuy\n-# Buying asks you to confirm first\.$/);
    fund(rig, IDS.bo, 6_000);
    const { done } = await buy(rig, BO, "🎖️ Medal");
    assert.equal(said(done!), "✅ You bought **🎖️ Medal**. You have 🪙 1,000 left.");
    assert.match(said(await rig.command("shop", {}, { user: BO })), /One each\. You have this\./);
    assert.match(said(await rig.command("balance", {}, { user: BO })), /🪙 \*\*1,000\*\*\. Number 1 of 1 in this server\.\n🎖️ Medal[\s\S]*Earned 🪙 0 in all\. Spent 🪙 5,000 in the shop\./);

    const card = ok(await rig.command("manage"));
    const id = rig.lastMessageId(card);
    for (const shown of [1, 2]) {
      ok(await rig.click("economy:mi:pick", { messageId: id, values: [String(shown)] }));
      assert.match(said(await rig.click(`economy:mi:${shown}:delete`, { messageId: id })), /It leaves the shop for good\. Members keep what they bought\./);
      ok(await rig.click(`economy:mi:${shown}:gone`, { messageId: id }));
    }
    assert.match(said(await rig.command("shop", {}, { user: BO })), /The shop is empty for now\. Staff can fill it with \/manage\./);
    ok(await rig.command("manage"));
    assert.match(said(await rig.command("shop", {}, { user: CY })), /The shop is empty for now/, "they don't come back");
    assert.equal(said(await rig.command("items", {}, { user: BO })), "## Your items\n🎖️ Medal");
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("a timed role: bought, given, ended by its timer; bought again adds time; Discord's refusal refunds; a rate limit queues it (scenarios 11, 12, 16)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const card = ok(await rig.command("manage"));
    const added = await submit(rig, "economy:mi:new:form", "economy-item", rig.lastMessageId(card), { fields: { name: "VIP for a week", price: "3,000", duration: "7d", stock: "" }, selected: { role: [MEMBER] } });
    assert.match(said(added), new RegExp(`Added VIP for a week to the shop\\.\\n## VIP for a week\\nGives <@&${MEMBER}> for 7 days\\.`));
    fund(rig, IDS.bo, 5_000);
    const first = await buy(rig, BO, "VIP for a week");
    assert.equal(said(first.confirm).split("\n")[0], "**Buy VIP for a week for 🪙 3,000?** You'll have 🪙 2,000 left.");
    assert.match(said(first.done!), new RegExp(`^✅ You bought \\*\\*VIP for a week\\*\\*\\. You have <@&${MEMBER}> until <t:\\d+:f>\\. You have 🪙 2,000 left\\.$`));
    assert.equal(balance(rig, IDS.bo), 2_000);
    assert.ok(rig.roles.get(IDS.bo)?.has(MEMBER));
    const ends = () => rig.query<{ expires_at: number }>("select expires_at from economy_roles where guild_id = ? and user_id = ?", G, IDS.bo)[0]?.expires_at;
    assert.ok(Math.abs(ends()! - (Date.now() + 7 * DAY)) < 60_000);
    assert.deepEqual(logLines(rig, IDS.bo).filter(line => line.kind === "bought").map(line => line.delta), [-3_000]);
    assert.equal(rig.query("select * from core_timers where module = 'economy' and kind = 'role'").length, 1);
    assert.deepEqual(sentTo(first.done!, LOG), ["🛒 Bo bought VIP for a week for 🪙 3,000."]);

    // Again with 2 days left: charged again, and it ends 9 days from now.
    rig.exec("update economy_roles set expires_at = ? where guild_id = ?", Date.now() + 2 * DAY, G);
    fund(rig, IDS.bo, 1_000);
    const again = await buy(rig, BO, "VIP for a week");
    assert.match(said(again.confirm), new RegExp(`You already have <@&${MEMBER}> until <t:\\d+:f>, so this adds 7 days\\.`));
    ok(again.done!);
    assert.equal(balance(rig, IDS.bo), 0);
    assert.ok(Math.abs(ends()! - (Date.now() + 9 * DAY)) < 60_000);
    const ran = await alarmsUntil(rig, 10 * DAY);
    assert.ok(ran.some(run => calls(run, "removeRole").length === 1), "its timer takes the role back");
    assert.ok(!rig.roles.get(IDS.bo)?.has(MEMBER));
    assert.equal(ends(), undefined);

    // Discord refuses the role: nothing is charged, the stock is as it was, and /settings shows why.
    fund(rig, IDS.cy, 3_000);
    rig.refuseRoles.set(MEMBER, "Missing Permissions (50013)");
    const refused = await buy(rig, CY, "VIP for a week");
    assert.equal(said(refused.done!), `I couldn't give you <@&${MEMBER}>, so you weren't charged. Staff have been told.`);
    assert.equal(balance(rig, IDS.cy), 3_000);
    assert.deepEqual(rig.query("select sold from economy_items where guild_id = ? and name = 'VIP for a week'", G), [{ sold: 2 }]);
    assert.deepEqual(logLines(rig, IDS.cy).map(line => line.kind), ["staff_give"]);
    assert.match(rig.query<{ detail: string }>("select detail from core_problems where module = 'economy' and purpose = 'shop-roles'")[0]!.detail, /My role must be above it, and I need Manage Roles/);
    // A rate limit: the sale stands and the role is queued.
    rig.refuseRoles.set(MEMBER, "slow down: 30 role changes a minute");
    const queued = await buy(rig, CY, "VIP for a week");
    assert.match(said(queued.done!), /You have 🪙 0 left\. Your role is on its way\. It can take a minute\./);
    assert.equal(rig.query("select * from core_queue where module = 'economy'").length, 1);
    rig.refuseRoles.clear();
    const drained = await alarmsUntil(rig, 2 * 60_000);
    assert.ok(drained.some(run => calls(run, "addRole").length === 1));
    assert.ok(rig.roles.get(IDS.cy)?.has(MEMBER));
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("buying is checked when the click lands: disabled buttons, a forged or double click, the last in stock, a new price, a needed role (scenarios 13-15, 18)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    item(rig, 100, "Raffle ticket", 3_000);
    item(rig, 101, "Last one", 100, { stock: 1 });
    item(rig, 102, "Pricey", 200);
    item(rig, 103, "Mods' hat", 50, { needs: MODERATOR });
    fund(rig, IDS.bo, 2_000);
    const shop = await rig.command("shop", {}, { user: BO });
    assert.match(said(shop), /\*\*Raffle ticket\*\* · 🪙 3,000\nYou need 🪙 1,000 more\./);
    assert.equal(components(lastMessage(shop)).find(found => found.customId === "economy:buy:100")?.disabled, true);
    assert.match(said(shop), new RegExp(`\\*\\*Mods' hat\\*\\* · 🪙 50\\nOnly for <@&${MODERATOR}>\\.`));
    const pressed = await rig.click("economy:buy:100", { messageId: rig.lastMessageId(shop), user: BO });
    assert.match(said(pressed), /^## 🛒 Shop\nYou need 🪙 1,000 more\./, "a disabled button pressed anyway is checked again");
    assert.match(said(await rig.click("economy:buy:103", { messageId: rig.lastMessageId(shop), user: BO })), /^## 🛒 Shop\nOnly for/);
    assert.equal(said(await rig.click("economy:ok:999", { user: BO })), "That button was used already, or it's too old. Start again.");
    assert.equal(balance(rig, IDS.bo), 2_000, "a forged confirm charges nothing");

    fund(rig, IDS.bo, 1_000);
    const twice = await buy(rig, BO, "Raffle ticket");
    assert.match(said(await rig.click(idLike(twice.confirm, /^economy:ok:/), { messageId: twice.id, user: BO })), /That button was used already/);
    assert.deepEqual([balance(rig, IDS.bo), held(rig, IDS.bo, 100)], [0, 1], "a double click buys once");

    fund(rig, IDS.bo, 500);
    fund(rig, IDS.cy, 500);
    const bo = await buy(rig, BO, "Last one", false), cy = await buy(rig, CY, "Last one", false);
    ok(await rig.click(idLike(bo.confirm, /^economy:ok:/), { messageId: bo.id, user: BO }));
    assert.match(said(await rig.click(idLike(cy.confirm, /^economy:ok:/), { messageId: cy.id, user: CY })), /^## 🛒 Shop\nSomeone bought the last one\./);
    assert.deepEqual([balance(rig, IDS.bo), balance(rig, IDS.cy)], [400, 500]);

    const pricey = await buy(rig, CY, "Pricey", false);
    rig.exec("update economy_items set price = 350 where guild_id = ? and id = 102", G);
    assert.match(said(await rig.click(idLike(pricey.confirm, /^economy:ok:/), { messageId: pricey.id, user: CY })), /The price changed to 🪙 350\. Press Buy again to pay that\./);
    assert.equal(balance(rig, IDS.cy), 500);
    rig.roles.set(IDS.cy, new Set([MODERATOR]));
    ok((await buy(rig, CY, "Mods' hat")).done!);
    assert.equal(balance(rig, IDS.cy), 450, "with the role, it can be bought");
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("Starter shop; request items: used, posted with Done for staff; a refused post keeps the item; or as tickets through the bus (scenarios 17, 43)", { skip, timeout: 90_000 }, async () => {
  const rig = await rigWith(["economy"], { requestChannel: REQUESTS });
  try {
    const card = ok(await rig.command("manage"));
    assert.match(said(card), /> \*\*Get started\*\*/);
    const started = await rig.click("economy:m:starter", { messageId: rig.lastMessageId(card) });
    assert.deepEqual(calls(started, "createRole").map(call => (call.args[0] as { name: string }).name), ["VIP ⭐"]);
    assert.match(said(started), /^> Added VIP for a week and Shout-out to the shop, and made the VIP ⭐ role\./);
    assert.ok(!customIds(started).includes("economy:m:starter"), "Starter shop goes once it was used");
    assert.doesNotMatch(said(started), /Get started/);

    fund(rig, IDS.bo, 4_000);
    ok((await buy(rig, BO, "Shout-out")).done!);
    ok((await buy(rig, BO, "Shout-out")).done!);
    const items = ok(await rig.command("items", {}, { user: BO }));
    assert.equal(said(items), "## Your items\n**Shout\\-out** ×2\nUse\n-# Request items ask staff for something. Press Use when you want it.");
    const shout = rig.query<{ id: number }>("select id from economy_items where guild_id = ? and name = 'Shout-out'", G)[0]!.id;
    const asked = ok(await rig.click(`economy:use:${shout}`, { messageId: rig.lastMessageId(items), user: BO }));
    assert.match(said(asked), /^Use Shout\\-out\? Staff will be told, and it's used up\./);
    const used = ok(await rig.click(idLike(asked, /^economy:ok:/), { messageId: rig.lastMessageId(items), user: BO }));
    assert.equal(said(used).split("\n")[0], "Staff have been told. They'll get to it soon.");
    assert.deepEqual(sentTo(used, REQUESTS), ["🛎️ **Bo** used **Shout\\-out** (request 1).\nDone"]);
    const post = used.actions.find(action => action.type === "send")!;
    const postId = "id" in post ? post.id : "";
    assert.equal(held(rig, IDS.bo, shout), 1);
    assert.equal(said(await rig.click("economy:req:1", { messageId: postId, user: CY })), "Only staff can mark requests done.");
    assert.equal(said(await rig.click("economy:req:1", { messageId: postId, user: ADA })), "✅ Shout\\-out for Bo, done by Ada.");

    rig.refuse.set(REQUESTS, "Missing Permissions (50013)");
    const again = ok(await rig.click(`economy:use:${shout}`, { messageId: rig.lastMessageId(items), user: BO }));
    assert.equal(said(await rig.click(idLike(again, /^economy:ok:/), { messageId: rig.lastMessageId(items), user: BO })), "I couldn't tell staff, so your item wasn't used. Try again later.");
    assert.equal(held(rig, IDS.bo, shout), 1, "the item stays");
    assertBalances(rig);
  } finally {
    rig.close();
  }

  // With REQUEST_TICKET_TYPE set and tickets in the bot (a test listener here), Use it opens a ticket instead.
  const tickets = await rigWith(await filesFor(["economy"], { probe: PROBE }, { "lib/economy/items.ts": text => text.replace("REQUEST_TICKET_TYPE: string | null = null", 'REQUEST_TICKET_TYPE: string | null = "request"') }), { requestChannel: REQUESTS });
  try {
    item(tickets, 100, "Custom emoji", 100, { tell: true });
    for (const who of [BO, CY]) fund(tickets, who.id, 100);
    for (const who of [BO, CY]) ok((await buy(tickets, who, "Custom emoji")).done!);
    const use = async (who: { id: string; name: string }) => {
      const items = ok(await tickets.command("items", {}, { user: who }));
      const asked = ok(await tickets.click("economy:use:100", { messageId: tickets.lastMessageId(items), user: who }));
      return ok(await tickets.click(idLike(asked, /^economy:ok:/), { messageId: tickets.lastMessageId(items), user: who }));
    };
    const opened = await use(BO);
    assert.equal(said(opened), "I opened a ticket for it in <#200000000000000099>. Staff will get to it there.");
    assert.deepEqual(sentTo(opened, REQUESTS), [], "no post: the ticket is the request");
    const seen = tickets.query<{ data: string }>("select data from probe_seen").map(row => JSON.parse(row.data));
    assert.deepEqual(seen.map(data => [data.from, data.ref, data.answer, data.type, data.answers]), [["economy", "request:1", false, "request", [{ label: "Item", value: "Custom emoji" }]]]);
    assert.deepEqual(tickets.query("select ticket, status from economy_requests where guild_id = ?", G), [{ ticket: 7, status: "open" }]);
    assert.equal(said(await use(CY)), "You have a ticket open already.");
    assert.equal(held(tickets, IDS.cy, 100), 1, "a refused ticket keeps the item");
    const ticket = { number: 7, type: "request", opener: IDS.bo, channel: "200000000000000099", ref: "request:1", status: "closed", claimedBy: null, outcome: null, rating: null };
    await emit(tickets, "tickets:closed", { ticket: { ...ticket, from: "store" }, by: IDS.ada, reason: "" });
    assert.deepEqual(tickets.query("select status from economy_requests where guild_id = ?", G), [{ status: "open" }], "another module's ticket isn't economy's");
    await emit(tickets, "tickets:closed", { ticket: { ...ticket, from: "economy" }, by: IDS.ada, reason: "" });
    assert.deepEqual(tickets.query("select status, done_by from economy_requests where guild_id = ?", G), [{ status: "done", done_by: IDS.ada }]);
  } finally {
    tickets.close();
  }
});

test("the real-money check: Nitro is refused (by ctx.decide, or its word list when that throws); a movie night pick is fine (scenario 19)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    rig.decide = (async (request: { state: unknown }) => ({ answers: { money: { type: "noul", noul: /nitro/i.test(String(request.state)) ? 0.95 : 0.02 } } })) as never;
    const card = ok(await rig.command("manage"));
    const add = (name: string) => submit(rig, "economy:mi:new:form", "economy-item", rig.lastMessageId(card), { fields: { name, price: "500" } });
    const nitro = await add("Discord Nitro (1 month)");
    assert.match(said(nitro), /^> This shop is for things in this server, like roles and perks\. Coins can't buy things that cost real money, such as Nitro, gift cards, Robux or crypto\. To give those away, use a giveaway\./);
    assert.deepEqual(sentTo(nitro, LOG), ["🚫 Ada tried to add Discord Nitro \\(1 month\\) to the shop. Coins can't buy things that cost real money."]);
    assert.match(said(await add("Pick the next movie night film")), /^> Added Pick the next movie night film to the shop\./);
    rig.decide = async () => { throw new Error("the AI budget is used up"); };
    assert.match(said(await add("Nitro Classic")), /Coins can't buy things that cost real money/);
    assert.match(said(await add("Golden role")), /^> Added Golden role/);
    assert.deepEqual(rig.query("select name from economy_items where guild_id = ? and created_by <> '' order by id", G), [{ name: "Pick the next movie night film" }, { name: "Golden role" }]);
  } finally {
    rig.close();
  }
});

/** A Discord id made `ago` ms ago (an account that new). */
const madeAgo = (ago: number) => ((BigInt(Date.now() - ago - 1_420_070_400_000) << 22n) + 1n).toString();

test("sending coins: small gifts go, big ones confirm once; the alt rules bind the sender only; day one blocks nobody (scenarios 21-25)", { skip, timeout: 90_000 }, async () => {
  const rig = await rigWith();
  try {
    const coins = () => [balance(rig, IDS.ada), balance(rig, IDS.bo), balance(rig, IDS.cy)];
    // Day one: Bo joined a year ago, his account is years old (the test ids are from 2015).
    members.set(IDS.bo, { joinedAt: Date.now() - 365 * DAY });
    fund(rig, IDS.bo, 1_000);
    const gift = ok(await rig.command("give", { member: IDS.ada, amount: 200, note: "for the raffle" }, { user: BO }));
    assert.equal(said(gift), `💸 Bo sent **🪙 200** to <@${IDS.ada}>. "for the raffle"`);
    assert.equal(isPrivate(gift), false);
    assert.deepEqual(coins(), [200, 800, 0]);
    assert.deepEqual(logLines(rig, IDS.bo).filter(line => line.kind === "sent").map(line => [line.delta, line.other_id, line.note]), [[-200, IDS.ada, "for the raffle"]]);
    assert.deepEqual(logLines(rig, IDS.ada).map(line => [line.kind, line.delta, line.other_id]), [["got", 200, IDS.bo]]);

    fund(rig, IDS.bo, 5_400);
    const big = ok(await rig.command("give", { member: IDS.ada, amount: 5_000 }, { user: BO }));
    assert.equal(said(big).split("\n")[0], "Send 🪙 5,000 to Ada? You'll have 🪙 1,200 left.");
    assert.ok(isPrivate(big));
    assert.deepEqual(coins(), [200, 6_200, 0], "nothing moves before the confirm");
    const send = idLike(big, /^economy:ok:/);
    const sent = ok(await rig.click(send, { messageId: rig.lastMessageId(big), user: BO }));
    assert.equal(textOf(sent.actions.find(action => action.type === "edit") && (sent.actions.find(action => action.type === "edit") as { message: unknown }).message), "Sent.");
    assert.deepEqual(sentTo(sent, IDS.general), [`💸 Bo sent **🪙 5,000** to <@${IDS.ada}>.`]);
    assert.deepEqual(sentTo(sent, LOG), ["💸 Bo sent 🪙 5,000 to Ada."], "big sends are logged");
    assert.match(said(await rig.click(send, { messageId: rig.lastMessageId(big), user: BO })), /used already/);
    assert.deepEqual(coins(), [5_200, 1_200, 0], "two clicks moved it once");

    // Refusals, each changing nothing.
    const refused = async (text: string | RegExp, run: () => Promise<Run>) => {
      const before = coins();
      const answer = await run();
      assert.ok(isPrivate(answer));
      if (typeof text === "string") assert.equal(said(answer), text); else assert.match(said(answer), text);
      assert.deepEqual(coins(), before);
    };
    await refused("You can't send coins to yourself.", () => rig.command("give", { member: IDS.bo, amount: 10 }, { user: BO }));
    await refused("Bots don't have coins.", () => raw(rig, { kind: "command", name: "give", user: BO, options: { member: "300000000000000099", amount: 10 }, resolved: { users: { "300000000000000099": { id: "300000000000000099", name: "Helper", avatar: "", bot: true } } } }));
    await refused("Send at least 🪙 1.", () => rig.command("give", { member: IDS.ada, amount: 0 }, { user: BO }));
    members.set(IDS.cy, null);
    await refused("Cy isn't in this server.", () => rig.command("give", { member: IDS.cy, amount: 10 }, { user: BO }));
    members.delete(IDS.cy);
    await refused("You have 🪙 1,200, so you can't send 🪙 5,000.", () => rig.command("give", { member: IDS.ada, amount: 5_000 }, { user: BO }));
    const fresh = { id: madeAgo(3 * DAY), name: "Newbie" };
    fund(rig, fresh.id, 500);
    await refused(/^Your Discord account is too new to send coins\. You can from <t:\d+:R>\.$/, () => rig.command("give", { member: IDS.ada, amount: 10 }, { user: fresh }));
    members.set(IDS.bo, { joinedAt: Date.now() - DAY });
    await refused(/^New members can send coins 3 days after joining\. You can from <t:\d+:R>\.$/, () => rig.command("give", { member: IDS.ada, amount: 10 }, { user: BO }));
    members.delete(IDS.bo);
    rig.exec("update economy_members set frozen = 1 where guild_id = ? and user_id = ?", G, IDS.bo);
    await refused("Staff froze your coins, so you can't send them.", () => rig.command("give", { member: IDS.ada, amount: 10 }, { user: BO }));
    rig.exec("update economy_members set frozen = 0 where guild_id = ?", G);
    // Ada got 5,200 from members today; staff gifts to her don't count toward the 10,000.
    ok(await rig.command("change", { action: "give", member: IDS.ada, amount: 3_000 }, { user: CY, permissions: ["manageServer"] }));
    fund(rig, IDS.cy, 6_000);
    await refused(/^Ada can only get 🪙 4,800 more from other members today\. That resets <t:\d+:R>\.$/, () => rig.command("give", { member: IDS.ada, amount: 5_000 }, { user: CY }));

    // A member who joined yesterday still earns, buys and plays, and anyone may send to them.
    members.set(IDS.cy, { joinedAt: Date.now() - DAY });
    ok(await rig.command("daily", {}, { user: CY }));
    ok(await rig.command("work", {}, { user: CY }));
    assert.match(said(await rig.command("flip", { amount: 10 }, { user: CY })), /^## 🪙 (Heads|Tails)/);
    assert.match(said((await buy(rig, CY, "🎖️ Medal")).done!), /You bought/);
    assert.match(said(await rig.command("give", { member: IDS.cy, amount: 100 }, { user: BO })), /^💸 Bo sent \*\*🪙 100\*\* to/);
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("the casino: a flip pays 1.95×, its day row; slots; every refusal changes nothing; Again only for the player, on the same card; Odds and the 30 days (scenarios 26, 27, 31, 32)", { skip, timeout: 90_000 }, async () => {
  const files = await filesFor(["economy"]);
  const rig = await rigWith({ ...files, "lib/economy/casino/rng.ts": draws([0.1])["lib/economy/casino/rng.ts"]() });
  try {
    fund(rig, IDS.bo, 1_000);
    const won = ok(await rig.command("flip", { amount: 100, call: "heads" }, { user: BO }));
    assert.equal(said(won), "## 🪙 Heads\nYou called heads and won **🪙 95**. You have 🪙 1,095.\nFlip again · 🪙 100\nOdds\n-# A right call pays 1.95× your bet. The house keeps 2.5%.");
    assert.equal(isPrivate(won), false);
    assert.deepEqual(dayRows(rig, IDS.bo).map(row => [row.games, row.wagered, row.won]), [[1, 100, 195]]);
    const card = rig.lastMessageId(won), again = idLike(won, /^economy:again:/);
    assert.equal(again, `economy:again:flip:100:heads:${IDS.bo}`);
    const other = await rig.click(again, { messageId: card, user: CY });
    assert.equal(said(other), `This is <@${IDS.bo}>'s game. Start your own with /flip.`);
    assert.ok(isPrivate(other));
    const tooSoon = await rig.click(again, { messageId: card, user: BO });
    assert.match(said(tooSoon), /^Next game in [1-3] seconds?\.$/);
    earlier(rig, IDS.bo, 5_000);
    const replay = ok(await rig.click(again, { messageId: card, user: BO }));
    assert.deepEqual(replay.actions.map(action => [action.type, "messageId" in action ? action.messageId : ""]), [["edit", card]], "Again edits the same card");
    assert.equal(balance(rig, IDS.bo), 1_190);

    await rig.update({ ...files, "lib/economy/casino/rng.ts": draws([0.9])["lib/economy/casino/rng.ts"]() });
    earlier(rig, IDS.bo, 5_000);
    assert.match(said(await rig.command("flip", { amount: 100 }, { user: BO })), /^## 🪙 Tails\nYou called heads and lost 🪙 100\. You have 🪙 1,090\./);
    await rig.update({ ...files, "lib/economy/casino/rng.ts": draws([0.1, 0.1, 0.5])["lib/economy/casino/rng.ts"]() });
    earlier(rig, IDS.bo, 5_000);
    const slots = ok(await rig.command("slots", { amount: 100 }, { user: BO }));
    assert.equal(said(slots), "## 🎰 Slots\n🍒 🍒 🔔\nTwo cherries! You won **🪙 100**. You have 🪙 1,190.\nSpin again · 🪙 100\nOdds\n-# Pays from 2× (two 🍒) to 150× (three 7️⃣). It pays back 96% over many spins.");

    const refused = async (text: string, options: Record<string, string | number>, at: { channel?: string } = {}) => {
      earlier(rig, IDS.bo, 5_000);
      const before = [balance(rig, IDS.bo), total(rig, IDS.bo, "games")];
      const answer = await rig.command("flip", options, { user: BO, ...at });
      assert.equal(said(answer), text);
      assert.ok(isPrivate(answer));
      assert.deepEqual([balance(rig, IDS.bo), total(rig, IDS.bo, "games")], before);
    };
    await refused("You have 🪙 1,190, which isn't enough for that bet.", { amount: 5_000 });
    await refused("Bets are from 🪙 10 to 🪙 10,000.", { amount: 9 });
    await refused("Bets are from 🪙 10 to 🪙 10,000.", { amount: 20_000 });
    setEconomy(rig, { casinoChannels: [IDS.levels] });
    await refused(`The casino is in <#${IDS.levels}>.`, { amount: 10 });
    setEconomy(rig, { casinoChannels: [], casino: false });
    await refused("The casino is off in this server.", { amount: 10 });
    setEconomy(rig, { casino: true });
    rig.exec("update economy_members set frozen = 1 where guild_id = ? and user_id = ?", G, IDS.bo);
    await refused("Staff froze your coins, so you can't bet.", { amount: 10 });
    rig.exec("update economy_members set frozen = 0 where guild_id = ?", G);

    const odds = await rig.click("economy:odds", { user: CY });
    assert.ok(isPrivate(odds));
    assert.equal(said(odds), [
      "## How the casino pays",
      "**Coin flip.** You win half the time. A win pays 1.95× your bet. The house keeps 2.5%.",
      "**Slots.** Three 7️⃣ pay 150× (1 in 4,630). Three 💎 60× (1 in 751). Three ⭐ 30× (1 in 244). Three 🔔 20× (1 in 125). Three 🍋 12× (1 in 94). Three 🍒 10× (1 in 64). Two 🍒 2× (1 in 7). It pays back 96.0%, so the house keeps 4%.",
      "**Here, last 30 days.** 4 games. 🪙 400 bet. 🪙 590 paid back (147.5%).",
      "-# Coins are for fun. They can't be bought with money or cashed out. A payout that isn't a whole number of coins rounds up or down by chance, so on average each game pays exactly what it says.",
    ].join("\n"));
    assert.match(said(await rig.click("economy:odds", { user: CY, guild: IDS.guildB })), /\*\*Here, last 30 days\.\*\* Nobody has played here in the last 30 days\./);
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("the odds, worked out: slots pay back 96.04% over every combination; payouts round by chance, exact on average (scenarios 28, 29)", () => {
  const faces = REEL.flatMap(face => Array<string>(face.weight).fill(face.symbol));
  assert.equal(faces.length, 100);
  let paid = 0;
  for (const a of faces) for (const b of faces) for (const c of faces) paid += slotsPays([a, b, c]);
  assert.equal(paid / 1_000_000, 0.960416);
  assert.ok(Math.abs(slotsReturn() - 0.960416) < 1e-12);
  const seen = new Set<number>();
  let sum = 0;
  for (let i = 0; i < 10_000; i++) {
    const coins = payout(10, 1.95);
    seen.add(coins);
    sum += coins;
  }
  assert.deepEqual([...seen].sort(), [19, 20]);
  assert.ok(Math.abs(sum / 10_000 - 19.5) < 0.05, `mean ${sum / 10_000}`);
  for (let i = 0; i < 100; i++) assert.equal(payout(100, 1.95), 195);
});

test("ten games in ten events with the real rng.ts don't all come out the same (scenario 30)", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    fund(rig, IDS.bo, 10_000);
    const reels = new Set<string>();
    for (let i = 0; i < 10; i++) {
      earlier(rig, IDS.bo, 5_000);
      reels.add(said(await rig.command("slots", { amount: 10 }, { user: BO })).split("\n")[1]!);
    }
    assert.ok(reels.size > 1, [...reels].join(" | "));
  } finally {
    rig.close();
  }
});

test("staff changes: give with Undo once, logged with who and why; nobody but the owner changes their own; take takes what's there; reset; freeze (scenarios 34-37)", { skip, timeout: 90_000 }, async () => {
  const rig = await rigWith();
  try {
    const staff = { user: CY, permissions: ["manageServer" as const] };
    assert.equal((await rig.command("change", { action: "give", member: IDS.ada, amount: 5 }, { user: BO })).outcome.reason, "refused", "Manage Server only");
    const given = ok(await rig.command("change", { action: "give", member: IDS.ada, amount: 500, reason: "Event prize" }, staff));
    assert.equal(said(given), "Ada now has 🪙 500. That's 🪙 500 more.\nUndo");
    assert.deepEqual(logLines(rig, IDS.ada).map(line => [line.kind, line.delta, line.staff_id, line.note]), [["staff_give", 500, IDS.cy, "Event prize"]]);
    assert.deepEqual(sentTo(given, LOG), ['🧾 Cy gave Ada 🪙 500. They said "Event prize".']);
    const undo = idLike(given, /^economy:undo:/);
    assert.equal(said(await rig.click(undo, { messageId: rig.lastMessageId(given), user: CY })), "Undone. Ada has 🪙 0 again.");
    assert.equal(said(await rig.click(undo, { messageId: rig.lastMessageId(given), user: CY })), "That change was undone already, or it's too old to undo.");
    assert.equal(balance(rig, IDS.ada), 0);

    const own = "You can't change your own coins. The server owner can, or a setting in /settings allows it.";
    assert.equal(said(await rig.command("change", { action: "give", member: IDS.cy, amount: 100 }, staff)), own);
    assert.equal(balance(rig, IDS.cy), 0);
    assert.match(said(await rig.command("change", { action: "give", member: IDS.ada, amount: 100 })), /^Ada now has 🪙 100\./, "the owner may");
    setEconomy(rig, { staffSelfEdit: true });
    assert.match(said(await rig.command("change", { action: "give", member: IDS.cy, amount: 100 }, staff)), /^Cy now has 🪙 100\./);

    fund(rig, IDS.bo, 200);
    assert.equal(said(await rig.command("change", { action: "take", member: IDS.bo, amount: 500 }, staff)), "Bo now has 🪙 0. That's 🪙 200 less. They only had 🪙 200.\nUndo");
    assert.equal(said(await rig.command("change", { action: "set", member: IDS.bo, amount: 10_000 }, staff)), "Bo now has 🪙 10,000. They had 🪙 0.\nUndo");
    assert.equal(said(await rig.command("change", { action: "give", member: IDS.bo }, staff)), "Pick a member and an amount.");
    assert.equal(said(await rig.command("change", { action: "freeze", member: IDS.bo, reason: "alts" }, staff)), "Staff froze Bo's coins. They still earn, but can't send, bet or buy.");
    assert.match(said(await rig.command("balance", { member: IDS.bo }, { user: CY })), /❄️ Staff froze these coins\. They can't be sent, bet or spent for now\./);
    assert.match(said(await rig.command("richest", {}, { user: CY })), /^## 🏆 Richest members\n1\. \*\*Ada\*\* · 🪙 100\n2\. \*\*Cy\*\* · 🪙 100\nRichest/, "frozen members are left off");
    assert.equal(said(await rig.command("change", { action: "unfreeze", member: IDS.bo }, staff)), "Bo's coins work again.");

    // Reset one member: their coins, items, streak and history go; the shop roles they bought stay.
    item(rig, 100, "Club role", 1_000, { role: MEMBER });
    ok((await buy(rig, BO, "Club role")).done!);
    ok((await buy(rig, BO, "🎖️ Medal")).done!);
    ok(await rig.command("daily", {}, { user: BO }));
    assert.equal(said(await rig.command("change", { action: "reset", member: IDS.bo }, staff)), "Bo's coins, items, streak and history are reset. Roles from the shop stay.");
    assert.equal(wallet(rig, IDS.bo), undefined);
    assert.deepEqual(dayRows(rig, IDS.bo), []);
    assert.deepEqual(logLines(rig, IDS.bo).map(line => [line.kind, line.delta, line.note]), [["staff_reset", 0, "They had 4100."]]);
    assert.equal(held(rig, IDS.bo, 1), 0);
    assert.equal(rig.query("select * from economy_roles where guild_id = ? and user_id = ?", G, IDS.bo).length, 1);
    assert.ok(rig.roles.get(IDS.bo)?.has(MEMBER));
    const history = said(await rig.command("coin-history", { member: IDS.bo }, { user: ADA }));
    assert.match(history, /Staff \(<@300000000000000003>\) reset these coins\./);
    assert.equal(said(await rig.command("coin-history", { member: IDS.cy }, { user: BO })), "You can see your own history. Staff can see anyone's.");
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("reset everyone takes shop roles back through the queue; the export comes in parts that list everyone once (scenarios 38, 39)", { skip, timeout: 120_000 }, async () => {
  const rig = await rigWith();
  try {
    item(rig, 100, "Club role", 100, { role: MEMBER });
    for (const who of [BO, CY]) {
      fund(rig, who.id, 300);
      ok((await buy(rig, who, "Club role")).done!);
    }
    const asked = ok(await rig.command("change", { action: "reset" }));
    assert.match(said(asked), /^\*\*Reset everyone's coins\?\*\* Every member's coins, items, streaks and history go\. The shop, jobs, role pay and settings stay\. This can't be undone\.\nExport first\nReset coins and items\nReset and take back shop roles$/);
    const reset = ok(await rig.click("economy:reset:roles", { messageId: rig.lastMessageId(asked) }));
    assert.equal(said(reset), "Reset 2 members. Taking back 2 shop roles over the next minutes.");
    assert.deepEqual(rig.query("select count(*) as n from economy_members where guild_id = ?", G), [{ n: 0 }]);
    assert.deepEqual(rig.query("select count(*) as n from economy_inventory where guild_id = ?", G), [{ n: 0 }]);
    assert.deepEqual(rig.query("select user_id, kind from economy_log where guild_id = ?", G), [{ user_id: "*", kind: "reset_all" }]);
    assert.ok(rig.query("select * from economy_items where guild_id = ? and id = 100", G).length, "the shop stays");
    assert.match(sentTo(reset, LOG)[0]!, /🧾 Ada reset everyone's coins \(2 members\)\./);
    const taken = await alarmsUntil(rig, 2 * 60_000);
    assert.equal(taken.reduce((sum, run) => sum + calls(run, "removeRole").length, 0), 2);

    // 3,200 members: parts of 1,500 rows, with Next part, together everyone once.
    rig.exec("with recursive n(i) as (select 1 union all select i + 1 from n where i < 3200) insert into economy_members (guild_id, user_id, name, balance) select ?, '5' || printf('%017d', i), 'M' || i, i from n", G);
    const card = ok(await rig.command("manage"));
    const ids = new Set<string>();
    let part = 1, rows = 0;
    for (; part <= 5; part++) {
      const run = ok(await rig.click(`economy:export:${part}`, { messageId: rig.lastMessageId(card) }));
      const message = calls(run, "reply")[0]!.args[1] as { content: string; files: Array<{ name: string; data: Uint8Array }> };
      assert.equal(message.content, `Part ${part} of 3.`);
      const lines = Buffer.from(message.files[0]!.data).toString("utf8").split("\n");
      assert.equal(lines[0], "user_id,name,balance,earned,spent,streak,frozen,items");
      for (const line of lines.slice(1)) ids.add(line.split(",")[0]!);
      rows += lines.length - 1;
      if (part === 1) assert.equal(lines.length - 1, 1_500);
      if (!customIds(run).includes(`economy:export:${part + 1}`)) break;
    }
    assert.equal(part, 3);
    assert.deepEqual([rows, ids.size], [3_200, 3_200]);
  } finally {
    rig.close();
  }
});

test("display: the money renamed everywhere; boards without pings or frozen members; a balance card's buttons work for whoever presses (scenarios 40-42)", { skip, timeout: 90_000 }, async () => {
  const rig = await rigWith(await filesFor(["economy"], { probe: PROBE }));
  try {
    assert.equal(said(await rig.command("manage", { emoji: "taco" })), "That isn't an emoji. Pick one from the emoji list, or one of this server's.");
    const renamed = said(await rig.command("manage", { name: "tacos", emoji: "🌮" }));
    assert.match(renamed, /^> Your money is now called tacos 🌮\.\n## Economy\nYour money is \*\*tacos\*\* 🌮\./);
    assert.match(said(await rig.command("daily", {}, { user: BO })), /You got \*\*🌮 100\*\*/);
    assert.match(said(await rig.command("balance", {}, { user: BO })), /🌮 \*\*100\*\*/);
    assert.match(said(await rig.command("manage", { emoji: "<:taco:123456789012345678>" })), /now called tacos <:taco:123456789012345678>/);
    setEconomy(rig, { currencyEmoji: "🪙", currencyName: "coins" });

    // Boards: 12 members, one frozen; names never mentions.
    for (let i = 1; i <= 12; i++) rig.exec("insert into economy_members (guild_id, user_id, name, balance, frozen) values (?, ?, ?, ?, ?)", G, `3000000000000001${String(i).padStart(2, "0")}`, `<@${IDS.ada}> M${i}`, i * 1000, i === 12 ? 1 : 0);
    const rich = ok(await rig.command("richest", {}, { user: CY }));
    const lines = said(rich).split("\n");
    assert.equal(lines[0], "## 🏆 Richest members");
    assert.equal(lines[1], "1. **<@​300000000000000001\\> M11** · 🪙 11,000", "the frozen richest is left off; a name can't ping");
    assert.ok(customIds(rich).includes("economy:top:rich:1:next"), "10 a page");
    assert.doesNotMatch(said(rich), /<@\d/);
    // This week's top earners: prizes count; casino winnings and gifts don't.
    await emit(rig, "economy:reward", { user: IDS.cy, name: "Cy", amount: 70, from: "giveaways", note: "Won the raffle" });
    rig.exec("insert into economy_days (guild_id, user_id, day, won, wagered, games) values (?, ?, ?, 5000, 100, 1)", G, IDS.cy, Math.floor(Date.now() / DAY));
    fund(rig, IDS.ada, 1_000);
    ok(await rig.command("give", { member: IDS.cy, amount: 500 }));
    const week = said(await rig.click("economy:top:week:0", { user: CY }));
    assert.match(week, /^## 🏆 Top earners this week\n1\. \*\*Bo\*\* · 🪙 100\n2\. \*\*Cy\*\* · 🪙 70\n/);

    // Cy presses Daily on Bo's balance card: Cy's own daily, privately.
    const card = ok(await rig.command("balance", {}, { user: BO }));
    assert.deepEqual(customIds(card), ["economy:daily", "economy:work", "economy:shop", "economy:items", "economy:hist:me"]);
    const pressed = await rig.click("economy:daily", { messageId: rig.lastMessageId(card), user: CY });
    assert.ok(isPrivate(pressed));
    assert.match(said(pressed), /^☀️ You got \*\*🪙 100\*\* for your daily/);
    assert.equal(wallet(rig, IDS.cy)!.daily_at > 0, true);
    assert.match(said(await rig.click("economy:hist:me", { messageId: rig.lastMessageId(card), user: CY })), /^## Cy's last 7 days\n\*\*Today\*\* \+🪙 \d/);
  } finally {
    rig.close();
  }
});

test("a fresh bot with no setup: daily, work, chat coins, give, flip, slots, richest and the shop work, and nothing is posted unasked (scenario 43)", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["economy"], pool);
  try {
    const runs = [
      await rig.command("daily", {}, { user: BO }), await rig.command("work", {}, { user: BO }), await rig.message("hello everyone", { user: BO }),
      await rig.command("give", { member: IDS.cy, amount: 20 }, { user: BO }), await rig.command("flip", { amount: 10 }, { user: BO }),
    ];
    earlier(rig, IDS.bo, 5_000);
    runs.push(await rig.command("slots", { amount: 10 }, { user: BO }), await rig.command("richest", {}, { user: CY }), await rig.command("shop", {}, { user: CY }));
    for (const run of runs) ok(run);
    assert.match(said(runs[0]!), /You got \*\*🪙 100\*\*/);
    assert.match(said(runs[3]!), /^💸 Bo sent \*\*🪙 20\*\*/);
    assert.match(said(runs[6]!), /^## 🏆 Richest members\n1\. \*\*Bo\*\*/);
    assert.match(said(runs[7]!), /🎖️ Medal[\s\S]*🏆 Golden trophy/);
    assert.deepEqual(runs.flatMap(run => run.actions.filter(action => action.type === "send")), [], "nothing is posted unasked");
    assert.deepEqual(rig.query("select count(*) as n from economy_items"), [{ n: 2 }]);
    assertBalances(rig);
  } finally {
    rig.close();
  }
});

test("the balance rule: after 300 random actions by 10 members, every balance is its records; the sweep 200 days on prunes old rows only (scenario 33)", { skip, timeout: 240_000 }, async () => {
  const rig = await rigWith(await filesFor(["economy"], { probe: PROBE }), { receiveLimit: 0 });
  try {
    const people = [ADA, BO, CY, ...Array.from({ length: 7 }, (_, i) => ({ id: `3000000000000002${i}0`, name: `M${i}` }))];
    item(rig, 100, "Sticker", 40);
    item(rig, 101, "Hour role", 60, { role: MEMBER });
    rig.exec("update economy_items set duration_ms = ? where guild_id = ? and id = 101", HOUR, G);
    let seed = 7;
    const random = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648) / 2_147_483_648);
    const pick = <T>(list: readonly T[]) => list[Math.floor(random() * list.length)]!;
    const amount = (max: number) => 1 + Math.floor(random() * max);
    const undos: Array<{ id: string; messageId: string }> = [];
    const kinds = new Set<string>();
    for (let step = 0; step < 300; step++) {
      const who = pick(people), other = pick(people.filter(found => found !== who));
      earlier(rig, who.id, 25 * HOUR);
      const kind = pick(["daily", "work", "chat", "chat", "give", "give", "flip", "slots", "buy", "staff", "undo", "freeze", "reset", "prize", "charge", "trivia"]);
      kinds.add(kind);
      let run: Run;
      if (kind === "daily" || kind === "work") run = await rig.command(kind, {}, { user: who });
      else if (kind === "chat") run = await rig.message(`message number ${step}`, { user: who });
      else if (kind === "give") run = await rig.command("give", { member: other.id, amount: amount(400) }, { user: who });
      else if (kind === "flip" || kind === "slots") run = await rig.command(kind, { amount: 10 + amount(90) }, { user: who });
      else if (kind === "buy") {
        const shop = ok(await rig.command("shop", {}, { user: who }));
        run = await rig.click(`economy:buy:${pick([100, 101])}`, { messageId: rig.lastMessageId(shop), user: who });
        const yes = customIds(run).find(id => id.startsWith("economy:ok:"));
        if (yes) run = await rig.click(yes, { messageId: rig.lastMessageId(shop), user: who });
      } else if (kind === "staff") {
        run = await rig.command("change", { action: pick(["give", "take", "set"]), member: who.id, amount: amount(500) });
        const undo = customIds(run).find(id => id.startsWith("economy:undo:"));
        if (undo) undos.push({ id: undo, messageId: rig.lastMessageId(run) });
      } else if (kind === "undo") {
        const last = undos.pop();
        run = last ? await rig.click(last.id, { messageId: last.messageId }) : await rig.command("balance", {}, { user: who });
      } else if (kind === "freeze") run = await rig.command("change", { action: pick(["freeze", "unfreeze", "unfreeze"]), member: who.id });
      else if (kind === "reset") run = random() < 0.3 ? await rig.command("change", { action: "reset", member: who.id }) : await rig.command("items", {}, { user: who });
      else if (kind === "prize") run = await rig.command("emit", { event: "economy:reward", data: JSON.stringify({ user: who.id, name: who.name, amount: amount(300), from: "custom", ...(random() < 0.5 ? { note: "A prize" } : {}) }) });
      else if (kind === "charge") run = await rig.command("emit", { event: "economy:charge", data: JSON.stringify({ user: who.id, name: who.name, amount: amount(300), from: "custom" }) });
      else run = await rig.command("emit", { event: pick(["trivia:points", "leveling:level-up"]), data: JSON.stringify({ user: who.id, name: who.name, points: amount(300), reason: "round", players: 2, rank: 1, level: amount(5) + 1, from: 1 }) });
      ok(run);
    }
    assert.equal(kinds.size, 14, "every kind of action ran");
    assertBalances(rig);
    const before = rig.query("select user_id, balance from economy_members where guild_id = ? order by user_id", G);
    assert.ok(before.length >= 8);

    // 200 days on: every stored time and day moves back, then the daily sweep runs.
    rig.exec("update economy_days set day = day - 200");
    rig.exec("update economy_log set at = at - ?", 200 * DAY);
    rig.exec("update economy_pending set expires_at = expires_at - ?", 200 * DAY);
    rig.exec("update economy_roles set expires_at = expires_at - ? where expires_at is not null", 200 * DAY);
    rig.exec("insert into economy_log (guild_id, id, user_id, at, kind, delta) values (?, 99999, ?, ?, 'freeze', 0)", G, IDS.bo, Date.now() - 100 * DAY);
    earlier(rig, IDS.cy, 25 * HOUR);
    ok(await rig.command("daily", {}, { user: CY }));
    const cy = balance(rig, IDS.cy);
    rig.exec("delete from core_state where name = 'sweep_day'");
    ok(await rig.schedule("core:sweep"));
    assert.deepEqual(rig.query("select user_id, balance from economy_members where guild_id = ? and user_id <> ? order by user_id", G, IDS.cy), before.filter(row => (row as { user_id: string }).user_id !== IDS.cy), "no balance changes");
    assert.equal(balance(rig, IDS.cy), cy);
    assert.deepEqual(rig.query("select user_id from economy_days"), [{ user_id: IDS.cy }], "only today's day row is kept");
    assert.deepEqual(rig.query("select id from economy_log where guild_id = ? and id > 0", G).map(row => (row as { id: number }).id), [99999], "log lines under 180 days stay");
    assert.deepEqual(rig.query("select * from economy_pending"), []);
    assert.deepEqual(rig.query("select * from economy_roles where expires_at is not null"), [], "a timed role whose timer was missed is settled");
  } finally {
    rig.close();
  }
});
