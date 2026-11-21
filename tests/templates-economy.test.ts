// The economy template (templates/lib/economy/, docs/templates/economy.md): its acceptance scenarios (section 13), run
// through the real runtime as a preview runs a bot (tests/template-harness.ts). The casino's chance comes from
// casino/rng.ts, which a rig here swaps for fixed draws (TemplateRig.start with the bundled files; a bundle is loaded
// again for every event, so a rig's draws start from the top each time). The clock is moved by changing the rows that
// hold a cooldown, so no test sleeps.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { GuildMember, GuildRole } from "../src/types.ts";
import { components, IDS, lastMessage, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";
import { HIDDEN, SETTINGS } from "../templates/lib/economy/settings.ts";
import { FLIP_PAYS, payout, slotsPays, slotsReturn, THREE_PAY, TWO_CHERRIES } from "../templates/lib/economy/casino/odds.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const HOUR = 3_600_000, DAY = 86_400_000;
const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
/** Two ids the rig's people don't include: a bot's, and someone who has left the server. */
const stranger = "300000000000000009";
const GOING = "300000000000000010";

/** Roles the test servers have besides the preview's (a shop role has to sit under the bot's own role). */
const role = (id: string, name: string, position: number): GuildRole =>
  ({ id, name, position, color: 0, managed: false, permissions: [], mentionable: false, hoist: false });
const host = RecordingDiscordHost.prototype;
const originalRoles = host.listRoles, originalMember = host.fetchMember;
host.listRoles = async function (guild) { return [...await originalRoles.call(this, guild), role(IDS.roleA, "VIP", 3), role(IDS.roleB, "Mod", 4), role(IDS.roleC, "Gold", 5)]; };
/** People who aren't in the server, are bots, or joined just now: what fetchMember says of them. */
const absent = new Set<string>(), bots = new Set<string>(), joined = new Map<string, number>();
const members: { fetchMember(guild: string, user: string): Promise<GuildMember | null> } = host;
members.fetchMember = async function (this: RecordingDiscordHost, guild: string, user: string) {
  if (absent.has(user)) return null;
  const member = await originalMember.call(this, guild, user);
  return { ...member, ...(bots.has(user) ? { bot: true } : {}), ...(joined.has(user) ? { joinedAt: joined.get(user)! } : {}) };
};
test.after(() => { host.listRoles = originalRoles; members.fetchMember = originalMember; });
test.beforeEach(() => { absent.clear(); bots.clear(); joined.clear(); });

function ok(run: Run | undefined): Run {
  assert.ok(run, "the event ran");
  assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
  return run;
}
/** A message's words: a plain text one (a string), or every text of a layout. */
const words = (message: unknown) => (typeof message === "string" ? message : textOf(message));
const reply = (run: Run) => words(lastMessage(run));
const privateReply = (run: Run) => (lastMessage(run) as { ephemeral?: boolean } | undefined)?.ephemeral === true;
const called = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const ids = (run: Run) => components(lastMessage(run)).map(component => String(component.customId));
/** The customId of the first button in a message with this prefix ("economy:ok:"). */
const buttonId = (run: Run, prefix: string): string => {
  const found = ids(run).find(id => id.startsWith(prefix));
  assert.ok(found, `no button ${prefix} in ${ids(run).join(", ")}`);
  return found;
};
/** A run's replies (a click's public answers too): their words, and whether each was private. */
const answered = (run: Run) => run.actions.flatMap(action => (action.type === "reply"
  ? [{ text: words(action.message), private: typeof action.message === "object" && (action.message as { ephemeral?: boolean }).ephemeral === true }] : []));
const sentText = (run: Run, channel?: string) =>
  called(run, "send").filter(call => channel === undefined || call.args[0] === channel).map(call => words(call.args[1])).join("\n");
const wallet = (rig: TemplateRig, user: string, guild = A) => rig.query<{ balance: number; earned: number; spent: number; streak: number; best_streak: number; frozen: number; daily_at: number; work_at: number; chat_at: number; chat_today: number; got_today: number }>(
  "select * from economy_members where guild_id = ? and user_id = ?", guild, user)[0];
const balance = (rig: TemplateRig, user: string, guild = A) => wallet(rig, user, guild)?.balance ?? 0;
const day = (rig: TemplateRig, user: string, guild = A) => rig.query<{ daily: number; pay: number; work: number; works: number; chat: number; chats: number; prizes: number; wins: number; wagered: number; won: number; games: number }>(
  "select * from economy_days where guild_id = ? and user_id = ?", guild, user)[0];
type Line = { kind: string; delta: number; other_id: string | null; item_id: number | null; staff_id: string | null; source: string | null; note: string | null };
const logLines = (rig: TemplateRig, user?: string, guild = A): Line[] => user === undefined
  ? rig.query<Line>("select * from economy_log where guild_id = ? order by id", guild)
  : rig.query<Line>("select * from economy_log where guild_id = ? and user_id = ? order by id", guild, user);
const item = (rig: TemplateRig, id: number) => rig.query<{ name: string; price: number; role_id: string | null; stock: number | null; per_member: number | null; sold: number; deleted: number; tell_staff: number; needs_role: string | null; duration_ms: number | null }>("select * from economy_items where guild_id = ? and id = ?", A, id)[0]!;

/** The balance rule (economy.md section 7), checked for everyone: balance = Σ day rows + Σ log lines, and never below 0. */
function assertLedger(rig: TemplateRig, guild = A) {
  const rows = rig.query<{ user_id: string; balance: number; days: number; logs: number }>(
    `select m.user_id, m.balance,
       coalesce((select sum(daily + pay + work + chat + prizes + won - wagered) from economy_days d where d.guild_id = m.guild_id and d.user_id = m.user_id), 0) as days,
       coalesce((select sum(delta) from economy_log l where l.guild_id = m.guild_id and l.user_id = m.user_id), 0) as logs
     from economy_members m where m.guild_id = ?`, guild);
  for (const row of rows) {
    assert.equal(row.balance, row.days + row.logs, `${row.user_id}'s balance ${row.balance} isn't its records (days ${row.days}, log ${row.logs})`);
    assert.ok(row.balance >= 0, `${row.user_id} has ${row.balance}`);
  }
  assert.equal(rig.query("select count(*) as n from economy_members where guild_id = ? and balance < 0", guild)[0]!.n, 0, "no balance is below 0");
}

/** A setting or a hidden value, stored the way /settings stores it, keeping what is there. */
function setEconomy(rig: TemplateRig, values: Record<string, unknown>, guild = A) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'economy'", guild);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'economy', ?) on conflict (guild, module) do update set value = excluded.value",
    guild, JSON.stringify({ ...(row ? JSON.parse(row.value) : {}), ...values }));
}

/** Move a member's cooldown back by `ms` (the clock the bot reads is real; the rows are what it compares). */
const ago = (rig: TemplateRig, user: string, column: "daily_at" | "work_at" | "chat_at" | "game_at", ms: number, guild = A) =>
  rig.exec(`update economy_members set ${column} = ? where guild_id = ? and user_id = ?`, Date.now() - ms, guild, user);

/** Coins to `user` the way staff give them (also the start of every test that needs a balance). */
async function fund(rig: TemplateRig, user: string, amount: number, by: Person = ada) {
  const run = await rig.command("coins change", { action: "give", member: user, amount, reason: "Test funds" }, { user: by });
  ok(run);
  return run;
}

/** One harmless event first, so the bot's tables exist before a test seeds them. */
async function warm(rig: TemplateRig) {
  ok(await rig.command("coins richest"));
}

/** A bot of the economy module alone, or with a probe module (BUS) beside it. */
async function start(ids: string[] = ["economy"]) {
  if (!ids.includes("probe")) return TemplateRig.start(["economy"], pool);
  const { files, modules } = await assembleTemplate(["economy"]);
  return TemplateRig.start({ ...files, "lib/probe/index.ts": BUS, "bot.ts": botTs([...modules, "probe"]) }, pool);
}

/** A rig whose casino draws from `draws` in order, then from the top again. */
async function casinoRig(draws: number[]) {
  const { files } = await assembleTemplate(["economy"]);
  const rng = `// Fixed draws for tests: casino/rng.ts swapped for this.\nlet at = 0;\nconst draws: number[] = ${JSON.stringify(draws)};\nexport function random(): number { return draws[at++ % draws.length]!; }\n`;
  return TemplateRig.start({ ...files, "lib/economy/casino/rng.ts": rng }, pool);
}

/** The staff card's message id. */
async function manage(rig: TemplateRig): Promise<string> {
  const run = await rig.command("coins manage", {}, { user: ada });
  ok(run);
  return rig.lastMessageId(run);
}
/** Add an item through the staff card's form (the real path): its id, from the card it answers with. */
async function addItem(rig: TemplateRig, msg: string, fields: Record<string, string>): Promise<number> {
  const run = await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields });
  ok(run);
  const found = /economy:mi:(\d+):form/.exec(ids(run).join(" "));
  assert.ok(found, `the new item's card: ${reply(run)}`);
  return Number(found[1]);
}
/** A staff-card click on an item's page ("role", "len", "stock", "needs", "tell", …), with the value picked. */
async function itemClick(rig: TemplateRig, msg: string, id: number, what: string, values?: string[]) {
  const run = await rig.click(`economy:mi:${id}:${what}`, { messageId: msg, ...(values ? { values } : {}) });
  ok(run);
  return run;
}
/** Press Buy on an item: the confirm's customId, and the shop card's message id. */
async function pressBuy(rig: TemplateRig, id: number, who: Person = ada) {
  const shop = await rig.command("coins shop", {}, { user: who });
  ok(shop);
  const msg = rig.lastMessageId(shop);
  const click = await rig.click(`economy:buy:${id}`, { messageId: msg, user: who });
  ok(click);
  return { shop, msg, click, confirm: ids(click).find(found => found.startsWith("economy:ok:")) };
}
/** Buy an item: its confirm pressed. */
async function purchase(rig: TemplateRig, id: number, who: Person = ada) {
  const pressed = await pressBuy(rig, id, who);
  assert.ok(pressed.confirm, "a buy asks to confirm");
  const done = await rig.click(pressed.confirm, { messageId: pressed.msg, user: who });
  ok(done);
  return { ...pressed, done };
}

/** The probe: emits the bus events economy listens to, runs a raid, and keeps the answers in its reply. */
const BUS = `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [{ name: "emit", group: "probe", description: "Emit a bus event", options: [
    { name: "what", description: "what", type: "string", required: true }, { name: "n", description: "n", type: "integer" },
    { name: "players", description: "players", type: "integer" }, { name: "reason", description: "reason", type: "string" }] }] },
  async command(event, ctx, core) {
    const guild = event.guild ?? "", user = event.user, n = Number(event.options.n ?? 0), what = String(event.options.what);
    let answers: unknown = [];
    if (what === "level") answers = await core.emit("leveling:level-up", { guild, user: user.id, name: user.name, level: n, from: n - 1 });
    if (what === "trivia") answers = await core.emit("trivia:points", { guild, user: user.id, name: user.name, points: n, reason: String(event.options.reason ?? "round"), players: Number(event.options.players ?? 2), rank: 1 });
    if (what === "reward") answers = await core.emit("economy:reward", { guild, user: user.id, name: user.name, amount: n, from: "probe", note: "Recycled 14 extras" });
    if (what === "prize") answers = await core.emit("economy:reward", { guild, user: user.id, name: user.name, amount: n, from: "probe" });
    if (what === "charge") answers = await core.emit("economy:charge", { guild, user: user.id, name: user.name, amount: n, from: "probe" });
    if (what === "raid") answers = [await core.raid.start(guild, { by: "probe", reason: "a test", ms: 600_000, force: true })];
    if (what === "calm") answers = [await core.raid.end(guild, user.id)];
    if (what === "closed") answers = await core.emit("tickets:closed", { guild, ticket: { number: n, type: "request", opener: user.id, channel: "1", from: String(event.options.reason ?? "economy"), ref: "request:" + n, status: "closed", claimedBy: null, outcome: null, rating: null }, by: user.id });
    await ctx.reply({ content: "answers " + JSON.stringify(answers), ephemeral: true });
  },
});`;

const emit = async (rig: TemplateRig, what: string, options: Record<string, string | number> = {}, who: Person = ada) => {
  const run = await rig.command("probe emit", { what, ...options }, { user: who });
  ok(run);
  return run;
};

// ——— Earning ———

/** A claim's addition to the member's day row, so tests don't add up totals themselves. */
async function dayDelta(rig: TemplateRig, user: string, part: "daily" | "pay" | "work" | "chat" | "prizes" | "won" | "wagered" | "games", run: () => Promise<Run>) {
  const before = day(rig, user)?.[part] ?? 0;
  const out = await run();
  ok(out);
  return { run: out, added: (day(rig, user)?.[part] ?? 0) - before };
}

test("a first daily pays the base amount with its tip, and a second claim an hour later changes nothing", { skip }, async () => {
  const rig = await start();
  try {
    const first = await rig.command("coins daily");
    ok(first);
    assert.equal(balance(rig, IDS.ada), 100);
    assert.equal(wallet(rig, IDS.ada)!.streak, 1);
    assert.equal(day(rig, IDS.ada)!.daily, 100);
    assert.match(reply(first), /☀️ You got \*\*🪙 100\*\* for your daily\./);
    assert.match(reply(first), /You also earn coins by chatting and with \/work\. See them with \/balance\./);
    assert.equal(privateReply(first), false, "the command's daily is public");

    ago(rig, IDS.ada, "daily_at", HOUR);
    const second = await rig.command("coins daily");
    ok(second);
    assert.equal(privateReply(second), true);
    assert.match(reply(second), /You already got today's daily\. The next one is ready <t:\d+:R>\./);
    assert.equal(balance(rig, IDS.ada), 100);
    assert.equal(day(rig, IDS.ada)!.daily, 100);

    ago(rig, IDS.ada, "daily_at", 21 * HOUR);
    const third = await rig.command("coins daily");
    ok(third);
    assert.ok(!reply(third).includes("You also earn coins"), "the tip is once");
    assert.match(reply(third), /That's 2 days in a row/);
    assert.equal(day(rig, IDS.ada)!.daily, 210, "100 and 110: the second day keeps its bonus");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a streak holds within 48 hours, ends after it, and its bonus stops growing at the setting's days", { skip }, async () => {
  const rig = await start();
  try {
    ok(await rig.command("coins daily"));
    // A 4-day streak claimed 30 hours ago: the fifth day, 100 + 4 × 10.
    rig.exec("update economy_members set streak = 4, best_streak = 4, daily_at = ? where guild_id = ? and user_id = ?", Date.now() - 30 * HOUR, A, IDS.ada);
    const kept = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(kept.added, 140);
    assert.equal(wallet(rig, IDS.ada)!.streak, 5);
    assert.match(reply(kept.run), /🪙 100 daily, 🪙 40 streak/);

    // 49 hours later the streak is gone: back to 100 and day 1, and the reply says so.
    rig.exec("update economy_members set daily_at = ? where guild_id = ? and user_id = ?", Date.now() - 49 * HOUR, A, IDS.ada);
    const broke = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(broke.added, 100, "a new streak starts at the base pay");
    assert.equal(wallet(rig, IDS.ada)!.streak, 1);
    assert.match(reply(broke.run), /Your 5-day streak ended, so it starts again today\./);
    assert.equal(wallet(rig, IDS.ada)!.best_streak, 5);

    // A 15-day streak pays the bonus for 10 days only (the cap): 100 + 100.
    rig.exec("update economy_members set streak = 15, best_streak = 15, daily_at = ? where guild_id = ? and user_id = ?", Date.now() - 30 * HOUR, A, IDS.ada);
    const capped = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(capped.added, 200);
    assert.equal(wallet(rig, IDS.ada)!.streak, 16);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("role pay adds up from each role with the daily, and a server without it reads no member", { skip }, async () => {
  const rig = await start();
  try {
    const quiet = await rig.command("coins daily");
    ok(quiet);
    assert.equal(called(quiet, "fetchMember").length, 0, "no role pay, no member read");
    assertLedger(rig);

    rig.exec("insert into economy_pay (guild_id, role_id, role_name, amount) values (?, ?, ?, ?)", A, IDS.roleA, "VIP", 250);
    rig.exec("insert into economy_pay (guild_id, role_id, role_name, amount) values (?, ?, ?, ?)", A, IDS.roleB, "Mod", 100);
    rig.roles.set(IDS.ada, new Set([IDS.roleA, IDS.roleB]));
    rig.exec("update economy_members set daily_at = 0 where guild_id = ? and user_id = ?", A, IDS.ada);
    const both = await dayDelta(rig, IDS.ada, "pay", () => rig.command("coins daily"));
    assert.equal(both.added, 350);
    assert.match(reply(both.run), /🪙 250 from @VIP, 🪙 100 from @Mod/);

    const neither = await rig.command("coins daily", {}, { user: bo });
    ok(neither);
    assert.equal(day(rig, IDS.bo)!.pay, 0);
    assert.equal(balance(rig, IDS.bo), 100);
    assert.match(reply(neither), /🪙 100 daily\./);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("the multiplier and a boost multiply the daily, and a boost timer that fires late changes nothing", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    setEconomy(rig, { multiplier: 2 });
    const doubled = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(doubled.added, 200);
    assert.match(reply(doubled.run), /2× coins\./);
    assertLedger(rig);

    // A 3× boost from the staff card replaces the multiplier, and ends with its timer.
    setEconomy(rig, { logChannel: IDS.levels, multiplier: 1 });
    const msg = await manage(rig);
    ok(await rig.click("economy:m:boost", { messageId: msg }));
    ok(await rig.click("economy:m:bx", { messageId: msg, values: ["3"] }));
    const started = await rig.click("economy:m:bl:3", { messageId: msg, values: [String(HOUR)] });
    ok(started);
    assert.match(reply(started), /🔥 3× coins until <t:\d+:f>\./);

    rig.exec("update economy_members set daily_at = 0 where guild_id = ? and user_id = ?", A, IDS.ada);
    const boosted = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(boosted.added, 300, "the boost, not the multiplier");
    assert.match(reply(boosted.run), /🔥 3× boost\./);

    const ended = ok(await rig.alarm());
    assert.match(sentText(ended, IDS.levels), /🔥 The 3× coin boost ended\./);
    const stored = JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'economy' and guild = ?", A)[0]!.value);
    assert.equal(stored.boostX, 0, "the boost is off");
    assert.equal(stored.boostUntil, 0);
    assert.equal(stored.logChannel, IDS.levels);

    rig.exec("update economy_members set daily_at = 0 where guild_id = ? and user_id = ?", A, IDS.ada);
    const after = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(after.added, 100);

    // A boost whose end passed with no timer (a restart): it counts for nothing either.
    setEconomy(rig, { boostX: 2, boostUntil: Date.now() - HOUR });
    rig.exec("update economy_members set daily_at = 0 where guild_id = ? and user_id = ?", A, IDS.ada);
    const stale = await dayDelta(rig, IDS.ada, "daily", () => rig.command("coins daily"));
    assert.equal(stale.added, 100);
    assert.ok(!reply(stale.run).includes("boost"));
    assertLedger(rig);
  } finally { rig.close(); }
});

test("work pays odd jobs between their two pays with one of their lines, once a cooldown, and a staff job pays its own", { skip }, async () => {
  const rig = await start();
  try {
    const first = await rig.command("coins work");
    ok(first);
    const paid = day(rig, IDS.ada)!.work;
    assert.ok(paid >= 30 && paid <= 70, `paid ${paid}`);
    assert.match(reply(first), /^💼 .+\n-# Odd jobs\. Next shift <t:\d+:R>\./);
    assert.equal(balance(rig, IDS.ada), paid);
    assert.equal(day(rig, IDS.ada)!.works, 1);

    const resting = await rig.command("coins work");
    ok(resting);
    assert.equal(privateReply(resting), true);
    assert.match(reply(resting), /You're still resting\. Your next shift starts <t:\d+:R>\./);
    assert.equal(day(rig, IDS.ada)!.work, paid);

    // Ten more shifts, each its own cooldown, in range and not all the same line or pay.
    const pays = [paid], lines = new Set([reply(first).split("\n")[0]]);
    for (let n = 0; n < 10; n++) {
      ago(rig, IDS.ada, "work_at", 2 * HOUR);
      const shift = await dayDelta(rig, IDS.ada, "work", () => rig.command("coins work"));
      pays.push(shift.added);
      lines.add(reply(shift.run).split("\n")[0]);
    }
    assert.ok(pays.every(pay => pay >= 30 && pay <= 70), JSON.stringify(pays));
    assert.ok(new Set(pays).size > 1, "the pay varies");
    assert.ok(lines.size > 1, "the lines vary");
    assert.equal(day(rig, IDS.ada)!.works, 11);
    assert.equal(balance(rig, IDS.ada), pays.reduce((sum, one) => sum + one, 0));

    // A job with @Mod pays its own range, only to a member who has it.
    rig.exec("insert into economy_jobs (guild_id, id, name, role_id, pay_min, pay_max, lines) values (?, 1, 'Moderator', ?, 100, 150, '')", A, IDS.roleB);
    rig.roles.set(IDS.cy, new Set([IDS.roleB]));
    ago(rig, IDS.cy, "work_at", 2 * HOUR);
    const mod = await rig.command("coins work", {}, { user: cy });
    ok(mod);
    const modPay = day(rig, IDS.cy)!.work;
    assert.ok(modPay >= 100 && modPay <= 150, `paid ${modPay}`);
    assert.match(reply(mod), /-# Moderator\. Next shift/);
    assert.match(reply(mod), /You worked a shift as Moderator and earned/);
    ago(rig, IDS.ada, "work_at", 2 * HOUR);
    const oddJob = await rig.command("coins work");
    ok(oddJob);
    assert.match(reply(oddJob), /-# Odd jobs\./);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a message earns once a minute in a day row, the same text earns nothing, and bots, DMs and short messages earn nothing", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    const paid = await rig.message("hello there");
    ok(paid);
    const earned = day(rig, IDS.ada)!.chat;
    assert.ok(earned >= 1 && earned <= 5, `earned ${earned}`);
    assert.equal(day(rig, IDS.ada)!.chats, 1);
    assert.equal(balance(rig, IDS.ada), earned);
    assert.equal(paid.calls.length, 0, "chat coins say nothing");
    assert.equal(paid.sql.length, 6, "core's four queries, the paying one and its day row");

    // Within the minute: one statement, no row.
    const cooling = await rig.message("another thing");
    ok(cooling);
    assert.equal(day(rig, IDS.ada)!.chat, earned);
    assert.equal(cooling.sql.length, 5, "core's four queries and the one that doesn't pay");

    // 61 s later different words pay; the same words as the last paid message don't.
    ago(rig, IDS.ada, "chat_at", 61_000);
    ok(await rig.message("a third line"));
    assert.equal(day(rig, IDS.ada)!.chats, 2);
    ago(rig, IDS.ada, "chat_at", 61_000);
    ok(await rig.message("a third line"));
    assert.equal(day(rig, IDS.ada)!.chats, 2, "the same words pay once");

    // A bot's message, a short one, and a message in no server (a DM): nothing.
    ok(await rig.message("beep boop", { fromBot: true }));
    ok(await rig.message("hi"));
    ok(await rig.message("hello in a DM", { guild: "" }));
    assert.equal(day(rig, IDS.ada)!.chats, 2);
    assert.equal(wallet(rig, IDS.bo), undefined);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("chat coins stop at the day's cap and in the no-coin channels, and two members earn separately", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    setEconomy(rig, { chatMin: 120, chatMax: 120, chatDailyCap: 200, noCoinChannels: [IDS.spam] });
    ok(await rig.message("first message"));
    assert.equal(day(rig, IDS.ada)!.chat, 120);
    ago(rig, IDS.ada, "chat_at", 61_000);
    ok(await rig.message("second message"));
    assert.equal(day(rig, IDS.ada)!.chat, 120, "120 + 120 is past the 200 cap");

    // Another member's own cap, day row and balance.
    ok(await rig.message("Bo says hello", { user: bo }));
    assert.equal(day(rig, IDS.bo)!.chat, 120);
    assert.equal(balance(rig, IDS.bo), 120);
    assert.equal(balance(rig, IDS.ada), 120);

    // A no-coin channel pays nothing, and chat off pays nothing anywhere.
    ago(rig, IDS.ada, "chat_at", 61_000);
    const quiet = await rig.message("spam spam spam", { channel: IDS.spam });
    ok(quiet);
    assert.equal(day(rig, IDS.ada)!.chat, 120);
    setEconomy(rig, { chatCoins: false });
    const off = await rig.message("hello again", { channel: IDS.general });
    ok(off);
    assert.equal(day(rig, IDS.ada)!.chat, 120);
    assert.equal(off.sql.length, 4, "core's four queries: the module stops at its settings");
    assertLedger(rig);
  } finally { rig.close(); }
});

// ——— Sending coins ———

/** A Discord account made `ms` ago: its id carries the time (give.ts's accountMade). */
const accountId = (ms: number) => String(((BigInt(ms) - 1_420_070_400_000n) << 22n) | 1n);

test("a small gift moves with a mention and two log lines, and a big one asks first and moves once", { skip }, async () => {
  const rig = await start();
  try {
    await fund(rig, IDS.bo, 1_000);
    const small = await rig.command("coins give", { member: IDS.ada, amount: 200, note: "for the raffle" }, { user: bo });
    ok(small);
    assert.equal(balance(rig, IDS.bo), 800);
    assert.equal(balance(rig, IDS.ada), 200);
    assert.match(reply(small), /💸 Bo sent \*\*🪙 200\*\* to <@300000000000000001>\. "for the raffle"/);
    assert.equal(privateReply(small), false, "a small gift's line is public");
    assert.deepEqual(logLines(rig, IDS.bo).filter(line => line.kind === "sent").map(line => [line.kind, line.delta]), [["sent", -200]]);
    assert.deepEqual(logLines(rig, IDS.ada).map(line => [line.kind, line.delta, line.other_id]), [["got", 200, IDS.bo]]);
    assert.equal(logLines(rig, IDS.ada)[0]!.note, "for the raffle");
    assertLedger(rig);

    // Big: a confirm first, and its two clicks move it once. At 5,000 the log channel hears it too.
    await fund(rig, IDS.bo, 5_200);
    setEconomy(rig, { logChannel: IDS.levels });
    const pressed = await rig.command("coins give", { member: IDS.ada, amount: 5_000 }, { user: bo });
    ok(pressed);
    assert.equal(privateReply(pressed), true);
    assert.match(reply(pressed), /Send 🪙 5,000 to Ada\? You'll have 🪙 1,000 left\./);
    const send = buttonId(pressed, "economy:ok:");
    const confirmed = await rig.click(send, { messageId: rig.lastMessageId(pressed), user: bo });
    ok(confirmed);
    const settled = confirmed.actions.find(action => action.type === "edit") as { message: unknown } | undefined;
    assert.match(textOf(settled?.message), /Sent\./);
    // The public line is the click's own answer, never a post in the channel.
    assert.deepEqual(answered(confirmed).map(said => said.private), [false]);
    assert.match(answered(confirmed)[0]!.text, /💸 Bo sent \*\*🪙 5,000\*\* to <@300000000000000001>\./);
    assert.equal(sentText(confirmed, IDS.general), "");
    assert.match(sentText(confirmed, IDS.levels), /💸 Bo sent 🪙 5,000 to Ada\./);
    const again = await rig.click(send, { messageId: rig.lastMessageId(pressed), user: bo });
    ok(again);
    assert.match(reply(again), /That button was used already, or it's too old\. Start again\./);
    assert.equal(balance(rig, IDS.bo), 1_000);
    assert.equal(balance(rig, IDS.ada), 5_200);
    assert.equal(logLines(rig, IDS.bo).filter(line => line.kind === "sent").length, 2, "one sent line per gift");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a big gift in a channel that won't take the bot's posts never asks to post there: it moves once, its line is the click's answer, and more presses find the confirm used", { skip }, async () => {
  const rig = await start();
  try {
    await fund(rig, IDS.bo, 5_000);
    const pressed = await rig.command("coins give", { member: IDS.ada, amount: 2_000 }, { user: bo });
    ok(pressed);
    // The channel refuses the bot's posts, as one that hides the bot does. Before, each press posted there, was refused,
    // undid the gift and left the confirm to be pressed again.
    rig.refuse.set(IDS.general, "Missing Access: the bot can't post in that channel");
    const send = buttonId(pressed, "economy:ok:"), at = { messageId: rig.lastMessageId(pressed), user: bo };
    const presses = [ok(await rig.click(send, at)), ok(await rig.click(send, at)), ok(await rig.click(send, at))];
    assert.deepEqual(presses.flatMap(run => called(run, "send")), [], "Discord is never asked to post in the channel");
    assert.deepEqual(answered(presses[0]!).map(said => said.private), [false], "the line is public");
    assert.match(answered(presses[0]!)[0]!.text, /💸 Bo sent \*\*🪙 2,000\*\* to <@300000000000000001>\./);
    assert.equal(textOf((presses[0]!.actions.find(action => action.type === "edit") as { message: unknown } | undefined)?.message), "Sent.");
    for (const again of presses.slice(1)) assert.match(reply(again), /That button was used already, or it's too old\. Start again\./);
    assert.equal(balance(rig, IDS.bo), 3_000);
    assert.equal(balance(rig, IDS.ada), 2_000);
    assert.equal(logLines(rig, IDS.bo).filter(line => line.kind === "sent").length, 1);

    // The click's answer itself refused: the gift stands, the confirm says the line didn't go, and it is used.
    const big = await rig.command("coins give", { member: IDS.ada, amount: 2_000 }, { user: bo });
    ok(big);
    rig.refusals.set("reply", "Missing Access");
    const said = ok(await rig.click(buttonId(big, "economy:ok:"), { messageId: rig.lastMessageId(big), user: bo }));
    rig.refusals.delete("reply");
    assert.equal(called(said, "reply").length, 1, "the line was asked for once");
    assert.equal(textOf((said.actions.find(action => action.type === "edit") as { message: unknown } | undefined)?.message), "Sent. I couldn't post it in this channel, so Ada wasn't told.");
    assert.match(reply(ok(await rig.click(buttonId(big, "economy:ok:"), { messageId: rig.lastMessageId(big), user: bo }))), /That button was used already/);
    assert.equal(balance(rig, IDS.bo), 1_000);
    assert.equal(balance(rig, IDS.ada), 4_000);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("every refusal of a gift says why and moves nothing: yourself, a bot, a stranger, too much, frozen, a new account, a new member and the receive limit", { skip }, async () => {
  const rig = await start();
  try {
    await fund(rig, IDS.bo, 1_000);
    const refused = async (options: Record<string, string | number>, who: Person = bo) => {
      const before = [balance(rig, who.id), balance(rig, IDS.ada)];
      const run = await rig.command("coins give", options, { user: who });
      ok(run);
      assert.equal(privateReply(run), true);
      assert.deepEqual([balance(rig, who.id), balance(rig, IDS.ada)], before, `${reply(run)} moved coins`);
      return reply(run);
    };

    assert.match(await refused({ member: IDS.bo, amount: 50 }), /You can't send coins to yourself\./);
    bots.add(stranger);
    assert.match(await refused({ member: stranger, amount: 50 }), /Bots don't have coins\./);
    absent.add(GOING);
    assert.match(await refused({ member: GOING, amount: 50 }), /That member isn't in this server\./);
    assert.match(await refused({ member: IDS.ada, amount: 2_000 }), /You have 🪙 1,000, so you can't send 🪙 2,000\./);

    ok(await rig.command("coins change", { action: "freeze", member: IDS.bo }, { user: ada }));
    assert.match(await refused({ member: IDS.ada, amount: 50 }), /Staff froze your coins, so you can't send them\./);
    ok(await rig.command("coins change", { action: "unfreeze", member: IDS.bo }, { user: ada }));

    // A Discord account three days old, with coins.
    const fresh = { id: accountId(Date.now() - 3 * DAY), name: "New" };
    await fund(rig, fresh.id, 100);
    assert.match(await refused({ member: IDS.ada, amount: 10 }, fresh), /Your Discord account is too new to send coins\. You can from <t:\d+:R>\./);

    // A member who joined yesterday, with an old account.
    const joiner = "300000000000000011";
    joined.set(joiner, Date.now() - DAY);
    await fund(rig, joiner, 100);
    assert.match(await refused({ member: IDS.ada, amount: 10 }, { id: joiner, name: "Jo" }), /New members can send coins 3 days after joining\. You can from <t:\d+:R>\./);

    // The receiver's limit from other members today: 300, and 200 already given by Bo.
    setEconomy(rig, { receiveLimit: 300 });
    ok(await rig.command("coins give", { member: IDS.cy, amount: 200 }, { user: bo }));
    assert.equal(balance(rig, IDS.cy), 200);
    const before = balance(rig, IDS.bo);
    const overLimit = await rig.command("coins give", { member: IDS.cy, amount: 200 }, { user: bo });
    ok(overLimit);
    assert.match(reply(overLimit), /Cy can only get 🪙 100 more from other members today\. That resets <t:\d+:R>\./);
    assert.equal(balance(rig, IDS.bo), before);
    assert.equal(balance(rig, IDS.cy), 200);

    // A newcomer may still receive: the rules bind the sender.
    ok(await rig.command("coins give", { member: joiner, amount: 50 }, { user: bo }));
    assert.equal(balance(rig, joiner), 150);
    assertLedger(rig);
  } finally { rig.close(); }
});

// ——— Shop ———

test("a fresh shop holds the two default items, and staff who delete them don't see them come back", { skip }, async () => {
  const rig = await start();
  try {
    const shop = await rig.command("coins shop");
    ok(shop);
    assert.match(reply(shop), /Medal/);
    assert.match(reply(shop), /Golden trophy/);
    assert.equal(rig.query("select count(*) as n from economy_items")[0]!.n, 2);

    const msg = await manage(rig);
    for (const id of [1, 2]) {
      await itemClick(rig, msg, id, "delete");
      ok(await rig.click(`economy:mi:${id}:gone`, { messageId: msg }));
    }
    assert.equal(rig.query("select count(*) as n from economy_items where deleted = 0")[0]!.n, 0);
    const empty = await rig.command("coins shop");
    ok(empty);
    assert.match(reply(empty), /The shop is empty for now\. Staff can fill it with \/manage\./);
    const later = await rig.command("coins shop");
    ok(later);
    assert.match(reply(later), /The shop is empty/);
  } finally { rig.close(); }
});

test("Starter shop's role is made once even when its card can't be redrawn: the items stay, and a second press says it was used", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    setEconomy(rig, { logChannel: IDS.levels });
    const msg = await manage(rig);
    rig.refusals.set("edit", "Missing Access");
    const made = await rig.click("economy:m:starter", { messageId: msg });
    ok(made);
    assert.equal(made.calls.filter(call => call.method === "createRole").length, 1);
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 2, "the items stay");
    assert.equal(storedSettings(rig).starterUsed, true);
    const again = await rig.click("economy:m:starter", { messageId: msg });
    ok(again);
    assert.equal(again.calls.filter(call => call.method === "createRole").length, 0, "no second role");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("Starter shop makes its VIP role and its two items once", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    setEconomy(rig, { logChannel: IDS.levels });
    const msg = await manage(rig);
    const made = await rig.click("economy:m:starter", { messageId: msg });
    ok(made);
    assert.match(reply(made), /Added VIP for a week and Shout-out to the shop, and made the VIP ⭐ role\./);
    const added = rig.query<{ name: string; role_id: string | null; duration_ms: number | null; tell_staff: number }>(
      "select name, role_id, duration_ms, tell_staff from economy_items where guild_id = ? and created_by != '' order by id", A);
    assert.deepEqual(added.map(item => [item.name, item.duration_ms, item.tell_staff]), [["VIP for a week", 7 * DAY, 0], ["Shout-out", null, 1]]);
    assert.ok(added[0]!.role_id, "the VIP item gives the role it made");
    assert.equal(storedSettings(rig).starterUsed, true);
    const again = await rig.click("economy:m:starter", { messageId: msg });
    ok(again);
    assert.match(reply(again), /Starter shop was used already\./);
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 2);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("buying a timed role charges once, gives the role and records it, and its timer takes the role back", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    assert.equal(item(rig, id).role_id, IDS.roleA);
    assert.equal(item(rig, id).duration_ms, 7 * DAY);
    await fund(rig, IDS.ada, 5_000);

    const bought = await purchase(rig, id);
    assert.match(reply(bought.done), /✅ You bought \*\*VIP for a week\*\*\. You have @VIP until <t:\d+:f>\. You have 🪙 2,000 left\./);
    assert.equal(balance(rig, IDS.ada), 2_000);
    assert.equal(wallet(rig, IDS.ada)!.spent, 3_000);
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true, "the role is given");
    const [row] = rig.query<{ role_id: string; item_id: number; expires_at: number }>("select * from economy_roles where guild_id = ? and user_id = ?", A, IDS.ada);
    assert.equal(row!.item_id, id);
    assert.ok(row!.expires_at > Date.now() + 7 * DAY - 5_000 && row!.expires_at < Date.now() + 7 * DAY + 5_000);
    assert.deepEqual(rig.query("select qty, bought from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", A, IDS.ada, id), [{ qty: 0, bought: 1 }]);
    assert.deepEqual(logLines(rig, IDS.ada).filter(line => line.kind === "bought").map(line => [line.delta, line.item_id]), [[-3_000, id]]);
    assert.equal(item(rig, id).sold, 1);
    assertLedger(rig);

    const ended = ok(await rig.alarm());
    assert.deepEqual(called(ended, "removeRole").map(call => call.args.slice(0, 3)), [[A, IDS.ada, IDS.roleA]]);
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), false);
    assert.equal(rig.query("select count(*) as n from economy_roles")[0]!.n, 0);
    assert.equal(balance(rig, IDS.ada), 2_000, "the timer moves no coins");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("buying a timed role again before it ends adds its days and charges again", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    await fund(rig, IDS.ada, 6_000);
    ok((await purchase(rig, id)).done);
    // Two days left of the first week.
    const left = Date.now() + 2 * DAY;
    rig.exec("update economy_roles set expires_at = ? where guild_id = ? and user_id = ?", left, A, IDS.ada);

    const again = await pressBuy(rig, id);
    assert.match(reply(again.click), /You already have @VIP until <t:\d+:f>, so this adds 7 days\./);
    ok(await rig.click(again.confirm!, { messageId: again.msg }));
    const [row] = rig.query<{ expires_at: number }>("select * from economy_roles where guild_id = ? and user_id = ?", A, IDS.ada);
    assert.ok(row!.expires_at > left + 7 * DAY - 5_000 && row!.expires_at < left + 7 * DAY + 5_000, "the old end plus a week");
    assert.equal(balance(rig, IDS.ada), 0);
    assert.equal(wallet(rig, IDS.ada)!.spent, 6_000);
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("an item you can't afford shows its reason on a disabled button, and a used or forged confirm charges nothing", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await fund(rig, IDS.ada, 2_000);
    const shop = await rig.command("coins shop");
    ok(shop);
    assert.match(reply(shop), /You need 🪙 1,000 more\./);
    const buy = components(lastMessage(shop)).find(component => String(component.customId) === `economy:buy:${id}`);
    assert.equal(buy?.disabled, true, "the Buy button is disabled");

    const forged = await rig.click("economy:ok:999", { messageId: rig.lastMessageId(shop) });
    ok(forged);
    assert.match(reply(forged), /That button was used already, or it's too old\. Start again\./);
    assert.equal(balance(rig, IDS.ada), 2_000);

    // A double click on a real confirm buys once.
    await fund(rig, IDS.ada, 2_000);
    const pressed = await pressBuy(rig, id);
    assert.ok(pressed.confirm);
    ok(await rig.click(pressed.confirm, { messageId: pressed.msg }));
    const second = await rig.click(pressed.confirm, { messageId: pressed.msg });
    ok(second);
    assert.match(reply(second), /That button was used already/);
    assert.equal(balance(rig, IDS.ada), 1_000);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 1);
    // Two spends back to back that the balance covers once: the second is refused, and nothing goes below 0.
    const other = await pressBuy(rig, 1); // The Medal, 5,000, beside the 1,000 left.
    assert.equal(other.confirm, undefined);
    assert.match(reply(other.click), /You need 🪙 4,000 more\./);
    assert.equal(balance(rig, IDS.ada), 1_000);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("with one left in stock, the second member's confirm says someone bought the last one and keeps every coin", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "Last one", price: "100" });
    await itemClick(rig, msg, id, "stock", ["1"]);
    await fund(rig, IDS.bo, 500);
    await fund(rig, IDS.cy, 500);

    // Cy presses Buy while the item is there; Bo buys and confirms first.
    const cyPress = await pressBuy(rig, id, cy);
    assert.ok(cyPress.confirm);
    ok((await purchase(rig, id, bo)).done);
    assert.equal(balance(rig, IDS.bo), 400);
    assert.equal(item(rig, id).stock, 0);
    const cyConfirm = await rig.click(cyPress.confirm!, { messageId: cyPress.msg, user: cy });
    ok(cyConfirm);
    assert.match(reply(cyConfirm), /Someone bought the last one\./);
    assert.equal(balance(rig, IDS.cy), 500);
    assert.equal(rig.query("select count(*) as n from economy_inventory where guild_id = ? and user_id = ?", A, IDS.cy)[0]!.n, 0);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a price changed between the confirm and the click is refused with the new price, and nothing is charged", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "Thing", price: "100" });
    await fund(rig, IDS.ada, 1_000);
    const pressed = await pressBuy(rig, id);
    rig.exec("update economy_items set price = 350 where guild_id = ? and id = ?", A, id);
    const done = await rig.click(pressed.confirm!, { messageId: pressed.msg });
    ok(done);
    assert.match(reply(done), /The price changed to 🪙 350\. Press Buy again to pay that\./);
    assert.equal(balance(rig, IDS.ada), 1_000);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 0);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a collectible with a limit can be bought once, and the second press says you have it", { skip }, async () => {
  const rig = await start();
  try {
    await fund(rig, IDS.ada, 5_000);
    ok((await purchase(rig, 1)).done); // The Medal, one each.
    assert.equal(balance(rig, IDS.ada), 0);
    assert.deepEqual(rig.query("select qty, bought from economy_inventory where guild_id = ? and user_id = ? and item_id = 1", A, IDS.ada), [{ qty: 1, bought: 1 }]);
    const second = await pressBuy(rig, 1);
    assert.equal(second.confirm, undefined, "no confirm");
    assert.match(reply(second.click), /You have this\./);
    assert.equal(balance(rig, IDS.ada), 0);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 1);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("an item only for a role can't be bought without it, and shopping with it works", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "Members only", price: "100" });
    await itemClick(rig, msg, id, "needs", [IDS.roleA]);
    await fund(rig, IDS.ada, 500);
    const without = await pressBuy(rig, id);
    assert.equal(without.confirm, undefined);
    assert.match(reply(without.click), /Only for <@&400000000000000001>\./);
    rig.roles.set(IDS.ada, new Set([IDS.roleA]));
    ok((await purchase(rig, id)).done);
    assert.equal(balance(rig, IDS.ada), 400);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("staff can't add an item that costs real money, whether the AI answers or only its word list does", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const decide = (noul: number) => async (request: { questions: object } | { items: Array<{ questions: object }> }) => {
      const answer = (item: { questions: object }) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul }])) });
      return "items" in request ? { results: request.items.map(answer) } : answer(request);
    };
    rig.decide = decide(0.95) as typeof rig.decide;
    const refused = await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields: { name: "Discord Nitro (1 month)", price: "1000" } });
    ok(refused);
    assert.match(reply(refused), /This shop is for things in this server, like roles and perks\. Coins can't buy things that cost real money/);
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 0);

    rig.decide = decide(0.01) as typeof rig.decide;
    const fair = await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields: { name: "Pick the next movie night film", price: "1000" } });
    ok(fair);
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 1);

    // The day's AI budget is out: the word list refuses what it knows.
    rig.decide = async () => { throw Object.assign(new Error("the day's AI budget is out"), { limit: "day" }); };
    const byWords = await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields: { name: "Robux 1,000", price: "1000" } });
    ok(byWords);
    assert.match(reply(byWords), /Coins can't buy things that cost real money/);
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 1);

    // The item's own message is read too: a fair name and description don't hide "DM me for $10 PayPal" in it.
    let saw = "";
    rig.decide = (async (request: { state?: string }) => {
      saw = request.state ?? "";
      return { answers: { money: { type: "noul", noul: 0.95 } } };
    }) as typeof rig.decide;
    const hidden = await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields: { name: "Shout-out", price: "1000", reply: "DM me for $10 PayPal" } });
    ok(hidden);
    assert.match(saw, /DM me for \$10 PayPal/, "the check reads the item's message");
    assert.match(reply(hidden), /Coins can't buy things that cost real money/);
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 1);
  } finally { rig.close(); }
});

test("a busy role give keeps the sale and queues the role, and a refused one charges nothing and says so", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    await fund(rig, IDS.ada, 3_000);

    // Discord's cap on role changes: the sale stands and the role is queued, then given by the queue.
    rig.refuseRoles.set(IDS.roleA, "slow down: the bot's role changes are over their limit");
    const busy = await purchase(rig, id);
    assert.match(reply(busy.done), /Your role is on its way\. It can take a minute\./);
    assert.equal(balance(rig, IDS.ada), 0);
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA) ?? false, false);
    rig.refuseRoles.delete(IDS.roleA);
    const drained = await rig.alarm();
    ok(drained);
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true, "the queue gave the role");
    assert.equal(balance(rig, IDS.ada), 0, "one charge, no refund");
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 1);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "refund").length, 0);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    assertLedger(rig);

    // Permissions missing: the charge, the stock and the item go back together, in the same event.
    await fund(rig, IDS.bo, 3_000);
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    const refused = await purchase(rig, id, bo);
    assert.match(reply(refused.done), /I couldn't give you @VIP, so you weren't charged\. Staff have been told\./);
    assert.equal(balance(rig, IDS.bo), 3_000);
    assert.equal(rig.roles.get(IDS.bo)?.has(IDS.roleA) ?? false, false);
    assert.equal(item(rig, id).sold, 1, "the earlier sale, and no other");
    assert.deepEqual(rig.query("select qty, bought from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", A, IDS.bo, id), []);
    assert.equal(logLines(rig, IDS.bo).filter(line => line.kind === "bought").length, 0);
    assert.equal(rig.query("select count(*) as n from core_problems where purpose = 'shop-roles'")[0]!.n, 1);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a permanent role on its way isn't sold twice: two confirms opened, one press, one charge and one queued role", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for good", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await fund(rig, IDS.ada, 6_000);
    // Both confirms are opened before either is pressed, so the shop's row has to say the grant is theirs already.
    const first = await pressBuy(rig, id), second = await pressBuy(rig, id);
    assert.ok(first.confirm && second.confirm, "two confirms");
    rig.refuseRoles.set(IDS.roleA, "slow down: the bot's role changes are over their limit");
    ok(await rig.click(first.confirm!, { messageId: first.msg }));
    const twice = await rig.click(second.confirm!, { messageId: second.msg });
    ok(twice);
    assert.match(reply(twice), /You have this\./);
    assert.equal(balance(rig, IDS.ada), 3_000, "one charge");
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 1);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 1, "one grant waits in the queue");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a take-back that waited while they bought the role again leaves the role with them", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    await fund(rig, IDS.ada, 6_000);
    ok((await purchase(rig, id)).done);
    // Its end comes while Discord's role changes are over their cap: the take-back waits in the queue.
    rig.refuseRoles.set(IDS.roleA, "slow down: the bot's role changes are over their limit");
    ok(await rig.alarm());
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 1, "the take-back is queued");
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true);
    // They buy it again before the queue gets to it: the role they paid for stays.
    rig.refuseRoles.delete(IDS.roleA);
    ok((await purchase(rig, id)).done);
    const drained = ok(await rig.alarm());
    assert.deepEqual(called(drained, "removeRole"), [], "the queued take-back left the role alone");
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true);
    assert.equal(rig.query("select count(*) as n from economy_roles")[0]!.n, 1);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    assert.equal(balance(rig, IDS.ada), 0, "two charges, no refund");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a member who came back to the server without the role gets it again when they buy it", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    await fund(rig, IDS.ada, 6_000);
    ok((await purchase(rig, id)).done);
    // They leave and come back: Discord took the role off, and the shop's row still runs.
    rig.roles.set(IDS.ada, new Set());
    const again = await purchase(rig, id);
    assert.deepEqual(called(again.done, "addRole").map(call => call.args.slice(0, 3)), [[A, IDS.ada, IDS.roleA]], "the role is given again");
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true);
    assert.ok(!reply(again.done).includes("on its way"), "the reply doesn't say it's queued");
    assertLedger(rig);
  } finally { rig.close(); }
});

test("queued grants of a role Discord won't give ask Discord once: the first is final on its first try and marks the role, the others aren't asked, and every payment, the stock, sold and the item come back", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    await itemClick(rig, msg, id, "stock", ["3"]);
    await fund(rig, IDS.ada, 6_000);
    await fund(rig, IDS.bo, 3_000);
    // Over Discord's cap: every sale stands, and every grant waits in the queue.
    rig.refuseRoles.set(IDS.roleA, "slow down: the bot's role changes are over their limit");
    ok((await purchase(rig, id)).done);
    const rebuy = await purchase(rig, id);
    assert.match(reply(rebuy.done), /Your role is on its way\./);
    ok((await purchase(rig, id, bo)).done);
    assert.equal(balance(rig, IDS.ada), 0);
    assert.equal(balance(rig, IDS.bo), 0);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 3, "three grants wait");
    assert.equal(item(rig, id).stock, 0);
    assert.equal(item(rig, id).sold, 3);
    // The wait is over, but Discord won't give the role. Before, each grant was asked three times, as the retry's throw
    // undid the mark: the first refusal is final now, and the role's mark keeps the others from asking.
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    const drained = ok(await rig.alarm());
    assert.equal(called(drained, "addRole").length, 1, "Discord is asked once");
    assert.ok(rig.query("select value from kv where key = ?", `economy:refused:${A}:${IDS.roleA}`).length, "the role is marked");
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0, "no grant is left");
    assert.equal(balance(rig, IDS.ada), 6_000, "both of Ada's payments are back");
    assert.equal(balance(rig, IDS.bo), 3_000, "and Bo's");
    assert.equal(wallet(rig, IDS.ada)!.spent, 0);
    assert.equal(item(rig, id).stock, 3);
    assert.equal(item(rig, id).sold, 0);
    assert.deepEqual(rig.query("select qty, bought from economy_inventory where guild_id = ? and item_id = ?", A, id), [], "the item is gone");
    assert.equal(rig.query("select count(*) as n from economy_roles")[0]!.n, 0);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 2);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "refund").reduce((sum, line) => sum + line.delta, 0), 6_000);
    assert.equal(rig.query("select count(*) as n from core_problems where purpose = 'shop-roles'")[0]!.n, 1, "staff see it once");
    // A buy while the mark holds is answered from it: Discord isn't asked.
    const marked = await purchase(rig, id, bo);
    assert.deepEqual(called(marked.done, "addRole"), []);
    assert.match(reply(marked.done), /I couldn't give you @VIP, so you weren't charged\./);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a timed role they already have from staff or a boost isn't sold to them", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "3000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    await fund(rig, IDS.ada, 5_000);
    // A booster's or staff's: the role with no shop row behind it, so its end would take their role away.
    rig.roles.set(IDS.ada, new Set([IDS.roleA]));
    const pressed = await pressBuy(rig, id);
    assert.equal(pressed.confirm, undefined, "no confirm");
    assert.match(reply(pressed.click), /You already have @VIP, so a timed one would take it away at the end\./);
    assert.equal(balance(rig, IDS.ada), 5_000);
    assert.equal(logLines(rig, IDS.ada).filter(line => line.kind === "bought").length, 0);
    assertLedger(rig);
  } finally { rig.close(); }
});


// ——— Items and requests ———

test("a request item is used up when staff are told, a non-staff Done is refused, and staff's Done marks it", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    setEconomy(rig, { requestChannel: IDS.levels });
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "Shout-out", price: "2000" });
    await itemClick(rig, msg, id, "tell");
    assert.equal(item(rig, id).tell_staff, 1);
    await fund(rig, IDS.ada, 3_000);
    ok((await purchase(rig, id)).done);
    assert.deepEqual(rig.query("select qty, bought from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", A, IDS.ada, id), [{ qty: 1, bought: 1 }]);

    const items = await rig.command("coins items");
    ok(items);
    assert.match(reply(items), /## Your items/);
    const use = await rig.click(`economy:use:${id}`, { messageId: rig.lastMessageId(items) });
    ok(use);
    assert.match(reply(use), /Use Shout.+ Staff will be told, and it's used up\./);
    const used = await rig.click(buttonId(use, "economy:ok:"), { messageId: rig.lastMessageId(items) });
    ok(used);
    assert.match(reply(used), /Staff have been told\. They'll get to it soon\./);
    assert.match(sentText(used, IDS.levels), /🛎️ \*\*Ada\*\* used \*\*Shout.+ \(request 1\)\./);
    assert.deepEqual(rig.query("select qty from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", A, IDS.ada, id), [{ qty: 0 }]);
    const [request] = rig.query<{ status: string; channel: string; message_id: string }>("select * from economy_requests where guild_id = ? and id = 1", A);
    assert.equal(request!.status, "open");
    assert.equal(request!.channel, IDS.levels);
    assert.deepEqual(logLines(rig, IDS.ada).filter(line => line.kind === "used").map(line => line.delta), [0], "using an item moves no coins");

    // Done is a public button: not staff, refused; staff, the post says who.
    const post = used.actions.find(action => action.type === "send") as { id: string; message: unknown };
    const doneId = components(post.message).map(component => String(component.customId)).find(id => id.startsWith("economy:req:"));
    assert.ok(doneId, "the post has a Done button");
    const outsider = await rig.click(doneId, { user: bo, permissions: [] });
    ok(outsider);
    assert.match(reply(outsider), /Only staff can mark requests done\./);
    assert.equal(rig.query<{ status: string }>("select status from economy_requests where id = 1")[0]!.status, "open");
    const staff = await rig.click(doneId!, { messageId: request!.message_id });
    ok(staff);
    assert.match(textOf((staff.actions.find(action => action.type === "edit") as { message: unknown }).message), /✅ Shout.+ for Ada, done by Ada\./);
    assert.equal(rig.query<{ status: string; done_by: string }>("select status, done_by from economy_requests where id = 1")[0]!.status, "done");

    // A channel that refuses keeps the item.
    await fund(rig, IDS.ada, 2_000);
    ok((await purchase(rig, id)).done);
    assert.deepEqual(rig.query("select qty from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", A, IDS.ada, id), [{ qty: 1 }]);
    const again = await rig.command("coins items");
    ok(again);
    const use2 = await rig.click(`economy:use:${id}`, { messageId: rig.lastMessageId(again) });
    ok(use2);
    rig.refuse.set(IDS.levels, "Missing Access: the bot can't post in that channel");
    const failed = await rig.click(buttonId(use2, "economy:ok:"), { messageId: rig.lastMessageId(again) });
    ok(failed);
    assert.match(reply(failed), /I couldn't tell staff, so your item wasn't used\. Try again later\./);
    assert.deepEqual(rig.query("select qty from economy_inventory where guild_id = ? and user_id = ? and item_id = ?", A, IDS.ada, id), [{ qty: 1 }]);
    assert.equal(rig.query("select count(*) as n from economy_requests")[0]!.n, 1);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a closed ticket marks its request done, and another module's ticket changes nothing", { skip }, async () => {
  const rig = await start(["economy", "probe"]);
  try {
    await emit(rig, "level", { n: 1 });
    for (const id of [1, 2]) rig.exec("insert into economy_requests (guild_id, id, user_id, item_id, channel, message_id, ticket, status, at) values (?, ?, ?, 0, ?, '0', ?, 'open', ?)", A, id, IDS.ada, IDS.levels, id, Date.now());
    ok(await emit(rig, "closed", { n: 1 }));
    assert.equal(rig.query<{ status: string }>("select status from economy_requests where id = 1")[0]!.status, "done");
    ok(await emit(rig, "closed", { n: 2, reason: "store" }));
    assert.equal(rig.query<{ status: string }>("select status from economy_requests where id = 2")[0]!.status, "open", "not economy's ticket");
  } finally { rig.close(); }
});

// ——— Casino ———

test("a flip pays 1.95 times a right call and takes the bet on a wrong one, written as one game in the day row", { skip }, async () => {
  const rig = await casinoRig([0.1, 0.9, 0.1]);
  try {
    await fund(rig, IDS.ada, 1_000);
    const won = await rig.command("coins flip", { amount: 100, call: "heads" });
    ok(won);
    assert.match(reply(won), /🪙 Heads/);
    assert.match(reply(won), /You called heads and won \*\*🪙 95\*\*\. You have 🪙 1,095\./);
    assert.match(reply(won), /A right call pays 1.95× your bet\. The house keeps 2.5%\./);
    assert.equal(balance(rig, IDS.ada), 1_095);
    assert.deepEqual([day(rig, IDS.ada)!.games, day(rig, IDS.ada)!.wagered, day(rig, IDS.ada)!.won], [1, 100, 195]);
    assertLedger(rig);

    ago(rig, IDS.ada, "game_at", 3_001);
    const lost = await rig.command("coins flip", { amount: 100, call: "tails" });
    ok(lost);
    assert.match(reply(lost), /You called tails and lost 🪙 100\. You have 🪙 995\./);
    assert.equal(balance(rig, IDS.ada), 995);
    assert.deepEqual([day(rig, IDS.ada)!.games, day(rig, IDS.ada)!.wagered, day(rig, IDS.ada)!.won], [2, 200, 195]);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("slots pays the table for three of a kind and two cherries, and nothing for the rest", { skip }, async () => {
  // A bundle is loaded for each event, so a rig's draws run from their first on every event: one rig per spin.
  const spin = async (draws: number[]) => {
    const rig = await casinoRig(draws);
    try {
      await fund(rig, IDS.ada, 1_000);
      const run = await rig.command("coins slots", { amount: 10 });
      ok(run);
      return { reply: reply(run), balance: balance(rig, IDS.ada), won: day(rig, IDS.ada)!.won, wagered: day(rig, IDS.ada)!.wagered };
    } finally { rig.close(); }
  };

  const jackpot = await spin([0.95, 0.95, 0.95, 0.5]);
  assert.match(jackpot.reply, /7️⃣ 7️⃣ 7️⃣/);
  assert.match(jackpot.reply, /Three 7️⃣! You won \*\*🪙 1,490\*\*\. You have 🪙 2,490\./);
  assert.equal(jackpot.balance, 2_490);
  assert.deepEqual([jackpot.won, jackpot.wagered], [1_500, 10]);

  const cherries = await spin([0.0, 0.0, 0.5, 0.5]);
  assert.match(cherries.reply, /🍒 🍒 🔔/);
  assert.match(cherries.reply, /Two cherries! You won \*\*🪙 10\*\*\. You have 🪙 1,010\./);
  assert.equal(cherries.balance, 1_010);

  const nothing = await spin([0.0, 0.3, 0.5]);
  assert.match(nothing.reply, /No luck this time\. You lost 🪙 10\. You have 🪙 990\./);
  assert.equal(nothing.balance, 990);
});

test("a bet outside the bounds, over the balance, with the casino off, elsewhere, frozen or too soon is refused and moves nothing", { skip }, async () => {
  const rig = await casinoRig([0.1, 0.1, 0.1, 0.1]);
  try {
    await fund(rig, IDS.bo, 500);
    const refused = async (options: Record<string, string | number>, at: { channel?: string } = {}) => {
      const before = balance(rig, IDS.bo);
      const run = await rig.command("coins flip", options, { user: bo, ...at });
      ok(run);
      assert.equal(privateReply(run), true);
      assert.equal(balance(rig, IDS.bo), before, `${reply(run)} moved coins`);
      return reply(run);
    };
    assert.match(await refused({ amount: 5 }), /Bets are from 🪙 10 to 🪙 10,000\./);
    assert.match(await refused({ amount: 20_000 }), /Bets are from 🪙 10 to 🪙 10,000\./);
    assert.match(await refused({ amount: 1_000 }), /You have 🪙 500, which isn't enough for that bet\./);

    setEconomy(rig, { casino: false });
    assert.match(await refused({ amount: 10 }), /The casino is off in this server\./);
    setEconomy(rig, { casino: true, casinoChannels: [IDS.levels] });
    assert.match(await refused({ amount: 10 }, { channel: IDS.general }), /The casino is in <#200000000000000002>\./);

    ok(await rig.command("coins change", { action: "freeze", member: IDS.bo }, { user: ada }));
    assert.match(await refused({ amount: 10 }, { channel: IDS.levels }), /Staff froze your coins, so you can't bet\./);
    ok(await rig.command("coins change", { action: "unfreeze", member: IDS.bo }, { user: ada }));

    // One game, then the 3-second gap.
    const played = await rig.command("coins flip", { amount: 10 }, { user: bo, channel: IDS.levels });
    ok(played);
    assert.match(await refused({ amount: 10 }, { channel: IDS.levels }), /Next game in \d+ seconds?\./);
    ago(rig, IDS.bo, "game_at", 3_001);
    ok(await rig.command("coins flip", { amount: 10 }, { user: bo, channel: IDS.levels }));
    assertLedger(rig);
  } finally { rig.close(); }
});

test("the casino's paytables and house edge are exact, and a payout's rounding keeps them at every bet", { skip }, async () => {
  assert.equal(FLIP_PAYS, 1.95);
  assert.ok(Math.abs(1 - FLIP_PAYS / 2 - 0.025) < 1e-9, "the flip keeps 2.5%");
  assert.ok(Math.abs(slotsReturn() - 0.9604) < 1e-4, `slots pay back ${slotsReturn()}`);
  for (const [symbol, times] of Object.entries(THREE_PAY)) assert.equal(slotsPays([symbol, symbol, symbol]), times);
  assert.equal(slotsPays(["🍒", "🍒", "🔔"]), TWO_CHERRIES);
  assert.equal(slotsPays(["🍒", "🍋", "🔔"]), 0);
  // 1.95 × 100 is whole: always 195. 1.95 × 10 is 19.5: 19 or 20, averaging 19.5.
  for (let n = 0; n < 100; n++) assert.equal(payout(100, FLIP_PAYS), 195);
  let total = 0;
  for (let n = 0; n < 10_000; n++) {
    const paid = payout(10, FLIP_PAYS);
    assert.ok(paid === 19 || paid === 20, `paid ${paid}`);
    total += paid;
  }
  assert.ok(Math.abs(total / 10_000 - 19.5) < 0.05, `mean ${total / 10_000}`);
});

test("Odds says what each game pays and what this server paid back, and Again is only the player's", { skip }, async () => {
  const rig = await casinoRig([0.1, 0.1, 0.1, 0.1]);
  try {
    const none = await rig.click("economy:odds");
    ok(none);
    assert.match(reply(none), /It pays back 96\.0%, so the house keeps 4%\./);
    assert.match(reply(none), /Nobody has played here in the last 30 days\./);
    await fund(rig, IDS.ada, 1_000);
    ok(await rig.command("coins flip", { amount: 100, call: "heads" }));
    const odds = await rig.click("economy:odds");
    ok(odds);
    assert.match(reply(odds), /1 game\. 🪙 100 bet\. 🪙 195 paid back \(195%\)/);

    ago(rig, IDS.ada, "game_at", 3_001);
    const card = await rig.command("coins flip", { amount: 100, call: "heads" });
    ok(card);
    const again = buttonId(card, "economy:again:flip:100");
    ago(rig, IDS.ada, "game_at", 3_001);
    const mine = await rig.click(again, { messageId: rig.lastMessageId(card) });
    ok(mine);
    assert.match(reply(mine), /You called heads/);
    const theirs = await rig.click(again, { messageId: rig.lastMessageId(card), user: bo });
    ok(theirs);
    assert.match(reply(theirs), /This is <@300000000000000001>'s game\. Start your own with \/flip\./);
  } finally { rig.close(); }
});


// ——— Levels, trivia and the bus ———

/** What a probe reply's answers were. */
const answers = (run: Run) => JSON.parse(reply(run).replace(/^answers /, "")) as unknown;

test("a level-up and trivia points become prizes in the day row, never multiplied, while a noted prize is a log line", { skip }, async () => {
  const rig = await start(["economy", "probe"]);
  try {
    await emit(rig, "level", { n: 5 });
    assert.equal(balance(rig, IDS.ada), 500);
    assert.deepEqual([day(rig, IDS.ada)!.prizes, day(rig, IDS.ada)!.wins], [500, 1]);
    assert.deepEqual(logLines(rig, IDS.ada), []);
    assertLedger(rig);

    // A boost doesn't multiply a prize.
    setEconomy(rig, { boostX: 2, boostUntil: Date.now() + HOUR });
    await emit(rig, "level", { n: 3 });
    assert.equal(balance(rig, IDS.ada), 800, "300, not 600");
    assert.equal(day(rig, IDS.ada)!.wins, 2);

    // Trivia: a coin for 10 points, a round only with two players, a daily answer always.
    await emit(rig, "trivia", { n: 250, players: 2 });
    assert.equal(balance(rig, IDS.ada), 825);
    await emit(rig, "trivia", { n: 250, players: 1 });
    assert.equal(balance(rig, IDS.ada), 825, "one player earns no round coins");
    await emit(rig, "trivia", { n: 130, players: 1, reason: "daily" });
    assert.equal(balance(rig, IDS.ada), 838);

    // A prize with a note is one reward log line, the history's "Got … from …", and no day row.
    const before = day(rig, IDS.ada)!.prizes;
    const noted = await emit(rig, "reward", { n: 140 });
    assert.deepEqual(answers(noted), [{ balance: 978 }]);
    assert.equal(day(rig, IDS.ada)!.prizes, before);
    const [line] = logLines(rig, IDS.ada);
    assert.deepEqual([line!.kind, line!.delta, line!.source, line!.note], ["reward", 140, "probe", "Recycled 14 extras"]);
    const history = await rig.command("coins coin-history");
    ok(history);
    assert.match(reply(history), /Got 🪙 140 from probe\. "Recycled 14 extras"/);

    // A prize without a note is a day total, like trivia's.
    const prize = await emit(rig, "prize", { n: 40 });
    assert.deepEqual(answers(prize), [{ balance: 1_018 }]);
    assert.equal(day(rig, IDS.ada)!.prizes, before + 40);

    // A fee: taken once with a charge line, refused when short or frozen, and a bad amount pays nothing.
    const paid = await emit(rig, "charge", { n: 30 });
    assert.deepEqual(answers(paid), [{ ok: true, balance: 988 }]);
    assert.deepEqual(logLines(rig, IDS.ada).map(line => [line.kind, line.delta]), [["reward", 140], ["charge", -30]]);
    const short = await emit(rig, "charge", { n: 100_000 });
    assert.deepEqual(answers(short), [{ ok: false, text: "You need 🪙 99,012 more." }]);
    assert.equal(balance(rig, IDS.ada), 988);
    ok(await rig.command("coins change", { action: "freeze", member: IDS.ada }, { user: ada }));
    const frozen = await emit(rig, "charge", { n: 30 });
    assert.deepEqual(answers(frozen), [{ ok: false, text: "Staff froze your coins, so you can't spend them." }]);
    ok(await rig.command("coins change", { action: "unfreeze", member: IDS.ada }, { user: ada }));
    assert.deepEqual(answers(await emit(rig, "reward", { n: 0 })), [], "a bad amount is paid to nobody");
    assert.equal(balance(rig, IDS.ada), 988);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a raid stops chat coins until it ends, and a busy decision refuses the item without touching coins", { skip }, async () => {
  const rig = await start(["economy", "probe"]);
  try {
    ok(await rig.message("hello there"));
    const earned = day(rig, IDS.ada)!.chat;
    assert.ok(earned >= 1);
    ok(await emit(rig, "raid"));
    ago(rig, IDS.ada, "chat_at", 61_000);
    const during = await rig.message("still here");
    ok(during);
    assert.equal(day(rig, IDS.ada)!.chat, earned, "nothing pays during a raid");
    ok(await emit(rig, "calm"));
    ago(rig, IDS.ada, "chat_at", 61_000);
    ok(await rig.message("after the raid"));
    assert.ok(day(rig, IDS.ada)!.chat > earned, "coins come back when it ends");
    assertLedger(rig);

    // ctx.decide saying wait: the event is undone, so no item is added and nothing is paid or charged.
    const msg = await manage(rig);
    const before = balance(rig, IDS.ada);
    rig.decide = (async () => { throw new Error("slow down: the decision service is over its limit"); }) as typeof rig.decide;
    const busy = await rig.click("economy:mi:new:form", { messageId: msg, modal: "economy-item", fields: { name: "A mug", price: "10" } });
    assert.equal(rig.query("select count(*) as n from economy_items where created_by != ''")[0]!.n, 0, "the busy event added nothing");
    assert.ok(busy.logs.some(line => /asked to wait/.test(line)) || !busy.outcome.ok, busy.logs.join("\n"));
    assert.equal(balance(rig, IDS.ada), before);
    assertLedger(rig);
  } finally { rig.close(); }
});

// ——— Staff ———

test("staff changes need Manage Server, land in the ledger and the log channel, and Undo works once", { skip }, async () => {
  const rig = await start();
  try {
    await warm(rig);
    setEconomy(rig, { logChannel: IDS.levels });
    const outsider = await rig.command("coins change", { action: "give", member: IDS.cy, amount: 500 }, { user: bo });
    assert.equal(outsider.outcome.ok, false);
    assert.equal(outsider.outcome.reason, "refused");
    assert.deepEqual(outsider.actions, [], "nothing ran");

    const gave = await rig.command("coins change", { action: "give", member: IDS.cy, amount: 500, reason: "Event prize" });
    ok(gave);
    assert.match(reply(gave), /Cy now has 🪙 500\. That's 🪙 500 more\./);
    assert.equal(balance(rig, IDS.cy), 500);
    assert.deepEqual(logLines(rig, IDS.cy).map(line => [line.kind, line.delta, line.staff_id, line.note]), [["staff_give", 500, IDS.ada, "Event prize"]]);
    assert.match(sentText(gave, IDS.levels), /🧾 Ada gave Cy 🪙 500\. They said "Event prize"\./);
    assertLedger(rig);

    const undo = buttonId(gave, "economy:undo:");
    const undone = await rig.click(undo);
    ok(undone);
    assert.match(reply(undone), /Undone\. Cy has 🪙 0 again\./);
    assert.equal(balance(rig, IDS.cy), 0);
    assert.deepEqual(logLines(rig, IDS.cy).map(line => line.kind), ["staff_give", "undo"]);
    const twice = await rig.click(undo);
    ok(twice);
    assert.match(reply(twice), /That change was undone already, or it's too old to undo\./);
    assert.equal(balance(rig, IDS.cy), 0);

    // Take takes what is there and says so; Set names what they had.
    ok(await rig.command("coins change", { action: "give", member: IDS.cy, amount: 200 }));
    const took = await rig.command("coins change", { action: "take", member: IDS.cy, amount: 500 });
    ok(took);
    assert.match(reply(took), /Cy now has 🪙 0\. That's 🪙 200 less\. They only had 🪙 200\./);
    assert.equal(balance(rig, IDS.cy), 0);
    assert.equal(logLines(rig, IDS.cy).at(-1)!.delta, -200);
    const set = await rig.command("coins change", { action: "set", member: IDS.cy, amount: 1_000 });
    ok(set);
    assert.match(reply(set), /Cy now has 🪙 1,000\. They had 🪙 0\./);
    assert.equal(balance(rig, IDS.cy), 1_000);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from economy_members where guild_id = ? and balance < 0", A)[0]!.n, 0);

    // Staff buttons are staff's: a member's press changes nothing.
    const pressed = await rig.click("economy:m:items", { user: bo, permissions: [] });
    ok(pressed);
    assert.match(reply(pressed), /Only staff can do that\./);
    const unchecked = await rig.click("economy:m:items", { user: bo, permissions: undefined });
    ok(unchecked);
    assert.match(reply(unchecked), /Only staff can do that\./, "a click without Discord permissions isn't staff's either");
    const allowed = await rig.click("economy:m:items", { user: bo, permissions: ["manageServer"] });
    ok(allowed);
    assert.match(reply(allowed), /## Shop items/, "the click's own Discord permissions");
    const reset = await rig.click("economy:reset:all", { user: bo, permissions: [] });
    ok(reset);
    assert.match(reply(reset), /Only staff can do that\./);
    assert.equal(balance(rig, IDS.cy), 1_000);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("staff can't change their own coins unless the server allows it, and the owner always can", { skip }, async () => {
  const rig = await start();
  try {
    rig.roles.set(IDS.bo, new Set([IDS.roleA]));
    const mine = await rig.command("coins change", { action: "give", member: IDS.bo, amount: 100 }, { user: bo, permissions: ["manageServer"] });
    ok(mine);
    assert.match(reply(mine), /You can't change your own coins\. The server owner can, or a setting in \/settings allows it\./);
    assert.equal(balance(rig, IDS.bo), 0);
    setEconomy(rig, { staffSelfEdit: true });
    const allowed = await rig.command("coins change", { action: "give", member: IDS.bo, amount: 100 }, { user: bo, permissions: ["manageServer"] });
    ok(allowed);
    assert.equal(balance(rig, IDS.bo), 100);
    // The owner may always change their own.
    const owners = await rig.command("coins change", { action: "give", member: IDS.ada, amount: 100 });
    ok(owners);
    assert.equal(balance(rig, IDS.ada), 100);
    // A staff member may act on someone below their highest role, not on the owner.
    ok(await rig.command("coins change", { action: "give", member: IDS.cy, amount: 50 }, { user: bo, permissions: ["manageServer"] }));
    assert.equal(balance(rig, IDS.cy), 50);
    const owner = await rig.command("coins change", { action: "take", member: IDS.ada, amount: 50 }, { user: bo, permissions: ["manageServer"] });
    ok(owner);
    assert.match(reply(owner), /Nobody can change the server's owner\./);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a frozen member still earns but can't send, bet or buy, and freezing is a line of no coins", { skip }, async () => {
  const rig = await start();
  try {
    await fund(rig, IDS.ada, 2_000);
    const froze = await rig.command("coins change", { action: "freeze", member: IDS.ada, reason: "A dispute" });
    ok(froze);
    assert.match(reply(froze), /Staff froze Ada's coins\. They still earn, but can't send, bet or buy\./);
    assert.equal(wallet(rig, IDS.ada)!.frozen, 1);
    assert.deepEqual(logLines(rig, IDS.ada).at(-1)!.delta, 0);
    assertLedger(rig);

    const daily = await rig.command("coins daily");
    ok(daily);
    assert.equal(balance(rig, IDS.ada), 2_100, "earning goes on");
    const send = await rig.command("coins give", { member: IDS.bo, amount: 10 });
    ok(send);
    assert.match(reply(send), /Staff froze your coins, so you can't send them\./);
    const flip = await rig.command("coins flip", { amount: 10 });
    ok(flip);
    assert.match(reply(flip), /Staff froze your coins, so you can't bet\./);
    const shop = await rig.command("coins shop");
    ok(shop);
    assert.match(reply(shop), /Staff froze your coins, so you can't buy\./);
    assert.equal(balance(rig, IDS.ada), 2_100);

    ok(await rig.command("coins change", { action: "unfreeze", member: IDS.ada }));
    ok(await rig.command("coins give", { member: IDS.bo, amount: 10 }));
    assert.equal(balance(rig, IDS.ada), 2_090);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a member's reset forgets their coins, items and history, writes one line, and leaves their shop roles", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP", price: "1000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await fund(rig, IDS.ada, 1_000);
    ok((await purchase(rig, id)).done);
    assert.equal(rig.query("select count(*) as n from economy_roles")[0]!.n, 1);

    const reset = await rig.command("coins change", { action: "reset", member: IDS.ada });
    ok(reset);
    assert.match(reply(reset), /Ada's coins, items, streak and history are reset\. Roles from the shop stay\./);
    assert.equal(wallet(rig, IDS.ada), undefined);
    assert.equal(rig.query("select count(*) as n from economy_days where user_id = ?", IDS.ada)[0]!.n, 0);
    assert.equal(rig.query("select count(*) as n from economy_inventory where user_id = ?", IDS.ada)[0]!.n, 0);
    assert.deepEqual(logLines(rig, IDS.ada).map(line => [line.kind, line.delta, line.note]), [["staff_reset", 0, "They had 0."]]);
    assert.equal(rig.query("select count(*) as n from economy_roles where user_id = ?", IDS.ada)[0]!.n, 1, "shop roles stay");
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), true);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("reset everyone clears balances, items and history, keeps the shop, and takes back shop roles through the queue", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP", price: "100" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await fund(rig, IDS.ada, 500);
    await fund(rig, IDS.bo, 100);
    ok((await purchase(rig, id)).done);
    const itemsBefore = rig.query("select count(*) as n from economy_items")[0]!.n;

    ok(await rig.click("economy:m:reset", { messageId: msg }));
    const confirmed = await rig.click("economy:reset:roles", { messageId: msg });
    ok(confirmed);
    assert.match(reply(confirmed), /Reset 2 members\. Taking back 1 shop role over the next minutes\./);
    for (const table of ["economy_members", "economy_days", "economy_inventory", "economy_pending", "economy_roles"]) {
      assert.equal(rig.query(`select count(*) as n from ${table}`)[0]!.n, 0, table);
    }
    assert.deepEqual(logLines(rig).map(line => [line.kind, line.delta, line.note]), [["reset_all", 0, "2 members."]]);
    assert.equal(rig.query("select count(*) as n from economy_items")[0]!.n, itemsBefore, "the shop stays");
    assert.ok(Number(rig.query("select count(*) as n from core_queue")[0]!.n) >= 1, "the take-backs are queued");

    const drained = ok(await rig.alarm());
    assert.deepEqual(called(drained, "removeRole").map(call => call.args.slice(0, 3)), [[A, IDS.ada, IDS.roleA]]);
    assert.equal(rig.roles.get(IDS.ada)?.has(IDS.roleA), false);
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0);
    assertLedger(rig);
  } finally { rig.close(); }
});

const TAKE_BACK_PROBLEM = `I can't take back <@&${IDS.roleA}>. My role must be above it, and I need Manage Roles.`;
const refusedMark = (rig: TemplateRig, role: string) => rig.query<{ value: string }>("select value from kv where key = ?", `economy:refused:${A}:${role}`)[0]?.value;

test("a reset's take-backs of a role Discord won't take ask Discord once: 50 shop roles of one refused role make one removeRole, mark it, and show the problem once", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP", price: "100" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    const people = Array.from({ length: 50 }, (_, i) => String(300000000000000200n + BigInt(i)));
    for (const user of people) {
      rig.exec("insert into economy_roles (guild_id, user_id, role_id, item_id, expires_at) values (?, ?, ?, ?, null)", A, user, IDS.roleA, id);
      rig.roles.set(user, new Set([IDS.roleA]));
    }
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    ok(await rig.click("economy:m:reset", { messageId: msg }));
    assert.match(reply(ok(await rig.click("economy:reset:roles", { messageId: msg }))), /Taking back 50 shop roles over the next minutes\./);
    const from = rig.runs.length;
    for (let n = 0; n < 20 && Number(rig.query("select count(*) as n from core_queue")[0]!.n); n++) {
      rig.exec("update core_queue set not_before = 0");
      const run = await rig.alarm();
      if (!run) break;
      ok(run);
    }
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0, "every take-back ended, none waits for a retry");
    assert.equal(rig.runs.slice(from).flatMap(run => called(run, "removeRole")).length, 1, "Discord is asked once");
    assert.ok(refusedMark(rig, IDS.roleA), "the role is marked");
    assert.deepEqual(rig.query("select detail from core_problems where purpose = 'shop-roles'").map(row => row.detail), [TAKE_BACK_PROBLEM]);
    assert.ok(people.every(user => rig.roles.get(user)?.has(IDS.roleA)), "the role stays theirs");
  } finally { rig.close(); }
});

test("a timed shop role Discord won't take back is asked for once, with no retries: its row stays, the role is marked, and the next end asks nothing", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "VIP for a week", price: "1000" });
    await itemClick(rig, msg, id, "role", [IDS.roleA]);
    await itemClick(rig, msg, id, "len", [String(7 * DAY)]);
    for (const who of [ada, bo]) {
      await fund(rig, who.id, 1_000);
      ok((await purchase(rig, id, who)).done);
    }
    rig.refuseRoles.set(IDS.roleA, "Missing Permissions");
    rig.exec("update core_timers set due = 0 where module = 'economy' and kind = 'role'");
    const from = rig.runs.length;
    for (let n = 0; n < 10; n++) {
      rig.exec("update core_queue set not_before = 0");
      const run = await rig.alarm();
      if (!run) break;
      ok(run);
    }
    assert.equal(rig.runs.slice(from).flatMap(run => called(run, "removeRole")).length, 1, "one end asks, the other answers from the mark");
    assert.equal(rig.query("select count(*) as n from core_queue")[0]!.n, 0, "nothing queued for a retry");
    assert.equal(rig.query("select count(*) as n from economy_roles")[0]!.n, 2, "both rows stay for the sweep");
    assert.ok(refusedMark(rig, IDS.roleA), "the role is marked");
    assert.deepEqual(rig.query("select detail from core_problems where purpose = 'shop-roles'").map(row => row.detail), [TAKE_BACK_PROBLEM]);
  } finally { rig.close(); }
});

// ——— Settings ———

/** How each /settings control is worked, and the value it should store. */
const SAMPLES: Record<string, string> = {
  currencyName: "tacos", currencyEmoji: "🍪", dailyAmount: "250", streakBonus: "25", streakMax: "5",
  workMin: "40", workMax: "90", workCooldown: "90m", chatMin: "2", chatMax: "9", chatCooldown: "45s",
  chatDailyCap: "150", multiplier: "2", maxBet: "500", minAccountAge: "20d", newMemberWait: "2d", receiveLimit: "300",
};
const DURATIONS: Record<string, number> = { workCooldown: 90 * 60_000, chatCooldown: 45_000, minAccountAge: 20 * DAY, newMemberWait: 2 * DAY };
const storedSettings = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'economy'", A)[0]?.value ?? "{}") as Record<string, unknown>;

test("every Economy setting round-trips through /settings, and the module reads it back", { skip }, async () => {
  const rig = await start();
  try {
    const panel = await rig.command("settings");
    ok(panel);
    const msg = rig.lastMessageId(panel);
    const page = await rig.click("core:s:go", { messageId: msg, values: ["economy"] });
    ok(page);
    assert.match(reply(page), /## ⚙️ Economy/);
    assert.match(reply(page), /\*\*Shop\*\* 0 items · \*\*Jobs\*\* Odd jobs only/);
    assert.ok(!reply(page).includes("Default items added"), "the hidden settings stay hidden");
    for (const [key, setting] of Object.entries(SETTINGS)) {
      if ((HIDDEN as readonly string[]).includes(key)) continue;
      let run: Run;
      let expected: unknown;
      if (setting.kind === "toggle") {
        run = await rig.click(`core:s:flip:economy:${key}`, { messageId: msg });
        expected = !setting.default;
      } else if (setting.kind === "channel") {
        const channel = key === "requestChannel" ? IDS.spam : IDS.levels;
        run = await rig.click(`core:s:set:economy:${key}`, { messageId: msg, values: [channel] });
        expected = channel;
      } else if (setting.kind === "channels") {
        const channels = key === "casinoChannels" ? [IDS.levels] : [IDS.spam];
        run = await rig.click(`core:s:set:economy:${key}`, { messageId: msg, values: channels });
        expected = channels;
      } else {
        const text = SAMPLES[key]!;
        run = await rig.click(`core:s:ask:economy:${key}`, { messageId: msg, modal: setting.kind === "text" ? "core-text" : "core-value", fields: { value: text } });
        expected = setting.kind === "number" ? Number(text) : setting.kind === "duration" ? DURATIONS[key]! : text;
      }
      ok(run);
      assert.match(reply(run), new RegExp(`Saved: ${setting.label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\.`), key);
      assert.deepEqual(storedSettings(rig)[key], expected, key);
    }

    // The module reads what /settings stored: 250 × 2 coins of tacos and cookies, no chat coins, no casino.
    const daily = await rig.command("coins daily");
    ok(daily);
    assert.equal(day(rig, IDS.ada)!.daily, 500);
    assert.match(reply(daily), /🍪 500/);
    const card = await rig.command("coins manage");
    ok(card);
    assert.match(reply(card), /Your money is \*\*tacos\*\* 🍪\./);
    const chat = await rig.message("hello there");
    ok(chat);
    assert.equal(wallet(rig, IDS.ada)!.chat_at, 0, "chat coins are off");
    const flip = await rig.command("coins flip", { amount: 10 });
    ok(flip);
    assert.match(reply(flip), /The casino is off in this server\./);
    assertLedger(rig);
  } finally { rig.close(); }
});

test("a bad value in /settings is refused with a sentence and changes nothing", { skip }, async () => {
  const rig = await start();
  try {
    const panel = await rig.command("settings");
    ok(panel);
    const msg = rig.lastMessageId(panel);
    const wrong = await rig.click("core:s:ask:economy:dailyAmount", { messageId: msg, modal: "core-value", fields: { value: "a lot" } });
    ok(wrong);
    assert.match(reply(wrong), /Daily coins takes a whole number from 0 to 1,000,000\./);
    assert.equal(storedSettings(rig).dailyAmount, undefined);
    const over = await rig.click("core:s:ask:economy:dailyAmount", { messageId: msg, modal: "core-value", fields: { value: "1000001" } });
    ok(over);
    assert.match(reply(over), /Daily coins takes a whole number from 0 to 1,000,000\./);
    const badChannel = await rig.click("core:s:set:economy:logChannel", { messageId: msg, values: ["not-a-channel"] });
    ok(badChannel);
    assert.match(reply(badChannel), /Log channel: that value doesn't fit/);
    assert.equal(storedSettings(rig).logChannel, undefined);
    // The good values still work.
    const good = await rig.click("core:s:ask:economy:dailyAmount", { messageId: msg, modal: "core-value", fields: { value: "250" } });
    ok(good);
    assert.equal(storedSettings(rig).dailyAmount, 250);
  } finally { rig.close(); }
});

test("renaming the money with /coins manage changes what every card shows, and an emoji that isn't one is refused", { skip }, async () => {
  const rig = await start();
  try {
    const renamed = await rig.command("coins manage", { name: "tacos", emoji: "🌮" });
    ok(renamed);
    assert.match(reply(renamed), /Your money is now called tacos 🌮\./);
    assert.deepEqual([storedSettings(rig).currencyName, storedSettings(rig).currencyEmoji], ["tacos", "🌮"]);
    const daily = await rig.command("coins daily");
    ok(daily);
    assert.match(reply(daily), /🌮 100/);
    const bad = await rig.command("coins manage", { name: "tacos", emoji: "an emoji" });
    ok(bad);
    assert.match(reply(bad), /That isn't an emoji\. Pick one from the emoji list, or one of this server's\./);
    assert.equal(storedSettings(rig).currencyEmoji, "🌮");
  } finally { rig.close(); }
});

// ——— What members look at ———

test("the balance card, the history and the boards read the ledger, and another's history is staff's", { skip }, async () => {
  const rig = await start();
  try {
    await fund(rig, IDS.ada, 500);
    await fund(rig, IDS.bo, 300);
    ok(await rig.command("coins give", { member: IDS.bo, amount: 100 }));

    const card = await rig.command("coins balance");
    ok(card);
    assert.match(reply(card), /🪙 \*\*400\*\*\. Number 1 of 2 in this server\./);
    const mine = await rig.command("coins balance", { member: IDS.bo });
    ok(mine);
    assert.match(reply(mine), /🪙 \*\*400\*\*\./);

    const history = await rig.command("coins coin-history");
    ok(history);
    assert.match(reply(history), /## Ada's last 7 days/);
    assert.ok(!reply(history).includes("Today"), "no day rows: the gift is a log line");
    assert.match(reply(history), /Sent 🪙 100 to <@300000000000000002>\./);
    const notStaff = await rig.command("coins coin-history", { member: IDS.bo }, { user: cy });
    ok(notStaff);
    assert.match(reply(notStaff), /You can see your own history\. Staff can see anyone's\./);
    const staff = await rig.command("coins coin-history", { member: IDS.bo });
    ok(staff);
    assert.match(reply(staff), /## Bo's last 7 days/);

    const board = await rig.command("coins richest");
    ok(board);
    assert.match(reply(board), /🏆 Richest members/);
    assert.match(reply(board), /1\. \*\*Ada\*\* · 🪙 400/);
    assert.match(reply(board), /2\. \*\*Bo\*\* · 🪙 400/);
    ok(await rig.command("coins change", { action: "freeze", member: IDS.ada }));
    const without = await rig.command("coins richest");
    ok(without);
    assert.ok(!reply(without).includes("Ada"), "a frozen member is left off");
    const frozenCard = await rig.command("coins balance");
    ok(frozenCard);
    assert.match(reply(frozenCard), /❄️ Staff froze these coins\. They can't be sent, bet or spent for now\./);
  } finally { rig.close(); }
});

// ——— The whole ledger ———

test("a mixed run of earning, gifts, buying, playing and staff edits keeps every balance equal to its records", { skip }, async () => {
  const rig = await start();
  try {
    const msg = await manage(rig);
    const id = await addItem(rig, msg, { name: "A badge", price: "120" });
    setEconomy(rig, { chatMin: 3, chatMax: 3, workCooldown: 60_000, logChannel: IDS.levels });
    for (let round = 0; round < 4; round++) {
      for (const who of [ada, bo, cy]) {
        ago(rig, who.id, "daily_at", 21 * HOUR);
        ago(rig, who.id, "chat_at", 61_000);
        ago(rig, who.id, "work_at", 2 * HOUR);
        ok(await rig.command("coins daily", {}, { user: who }));
        ok(await rig.message(`hello from ${who.name}`, { user: who }));
        ok(await rig.command("coins work", {}, { user: who }));
      }
      if (balance(rig, IDS.bo) > 250) ok(await rig.command("coins give", { member: IDS.cy, amount: 100 }, { user: bo }));
      if (balance(rig, IDS.cy) >= 120) ok((await purchase(rig, id, cy)).done);
      if (balance(rig, IDS.bo) >= 10) {
        ago(rig, IDS.bo, "game_at", 3_001);
        ok(await rig.command("coins flip", { amount: 10 }, { user: bo }));
      }
      ok(await rig.command("coins change", { action: "give", member: IDS.cy, amount: 45 }));
      ok(await rig.command("coins change", { action: "take", member: IDS.bo, amount: 20 }));
      ok(await rig.command("coins change", { action: "freeze", member: IDS.cy }));
      ok(await rig.command("coins change", { action: "unfreeze", member: IDS.cy }));
      assertLedger(rig);
    }
    assert.ok(logLines(rig).length > 10, "the history has the run in it");
    // And after a member's reset, the rows that are left still add up.
    ok(await rig.command("coins change", { action: "reset", member: IDS.cy }));
    assertLedger(rig);
  } finally { rig.close(); }
});
