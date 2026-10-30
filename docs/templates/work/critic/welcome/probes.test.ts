// Critic round 1 probes for welcome (branch worktree-agent-a76e09a9d16b4d312): each test prints FINDING lines for what
// goes wrong, and asserts only what it needs to keep going. Run from the module's worktree:
//   node --experimental-strip-types --test <this file>
import { test } from "node:test";
import assert from "node:assert/strict";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a76e09a9d16b4d312";
const { V8Exec } = await import(`${W}/src/runtime/index.ts`);
const { RecordingDiscordHost } = await import(`${W}/src/app/preview.ts`);
const { assembleTemplate } = await import(`${W}/src/templates/assemble.ts`);
const { IDS, TemplateRig, checkBot, textOf, components, lastMessage } = await import(`${W}/tests/template-harness.ts`);

const pool = new V8Exec({ prespawn: 1 });
test.after(() => pool.close());

const A = IDS.guildA;
const WELCOME = "200000000000000041", LOG = "200000000000000045";
const SLOW = "slow down: a bot can make 30 moderation actions per 60 s";
const BACKLOG = "rate limited by Discord for 2000 ms (try it again later)";
const DAY = 86_400_000;
const who = (n: number, name: string) => ({ id: `3000000000000002${String(n).padStart(2, "0")}`, name });
const cy = { id: IDS.cy, name: "Cy" }, bo = { id: IDS.bo, name: "Bo" };
const world = { members: 300, systemChannel: WELCOME as string | null };
{
  const host = RecordingDiscordHost.prototype as any;
  const original = host.getServer;
  host.getServer = async function (this: unknown, ...args: unknown[]) {
    const server = await original.apply(this, args);
    return { ...server, name: "Server A", members: world.members, systemChannel: world.systemChannel, icon: null };
  };
}
const finding = (text: string) => console.log(`FINDING ${text}`);
const see = (text: string) => console.log(`SEE ${text}`);
const sent = (run: any, channel?: string) => run.calls.filter((c: any) => c.method === "send" && (channel === undefined || c.args[0] === channel)).map((c: any) => c.args[1]);
const sentIds = (run: any, channel: string) => run.actions.flatMap((a: any) => (a.type === "send" && a.channel === channel ? [a.id] : []));
const called = (run: any, method: string) => run.calls.filter((c: any) => c.method === method);
const state = (rig: any) => JSON.parse(rig.query("select data from welcome_state where guild_id = ?", A)[0]?.data ?? "{}");
const patch = (rig: any, change: Record<string, unknown>) =>
  rig.exec("insert into welcome_state (guild_id, data) values (?, ?) on conflict (guild_id) do update set data = excluded.data", A, JSON.stringify({ ...state(rig), ...change }));
const quiet = (rig: any) => patch(rig, { lastCard: 0, batchDue: null, waveUntil: 0 });
const setWelcome = (rig: any, values: Record<string, unknown>) => {
  const [row] = rig.query("select value from core_settings where guild = ? and module = 'welcome'", A);
  rig.exec("insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value", A, JSON.stringify({ ...(row ? JSON.parse(row.value) : {}), ...values }));
};
async function fire(rig: any, ...kinds: string[]) {
  for (const kind of kinds) rig.exec("update core_timers set due = ? where module = 'welcome' and kind = ?", Date.now() - 1, kind);
  rig.alarms.set("core:timer", Date.now());
  return rig.alarm();
}
async function open(from: any = ["welcome"]) {
  world.members = 300; world.systemChannel = WELCOME;
  const rig = await TemplateRig.start(from, pool);
  await rig.command("help");
  return rig;
}
const timers = (rig: any, kind: string) => rig.query("select key, due from core_timers where module = 'welcome' and kind = ?", kind);

test("1. Ping a role is on in code, so the manifest asks for mentionRoles for the whole bot", { timeout: 120_000 }, async () => {
  const alone = await checkBot((await assembleTemplate(["welcome"])).files, { pool });
  const composed = await checkBot((await assembleTemplate(["tickets", "welcome"])).files, { pool });
  see(`welcome alone: mentionRoles=${alone.manifest?.mentionRoles}; tickets+welcome: mentionRoles=${composed.manifest?.mentionRoles}`);
  if (alone.manifest?.mentionRoles) finding("PING_ROLE = true: every bot with welcome gets mentionRoles, so every module's role mention in a post can ping (rule: ROLE_PINGS = false)");
});

test("2. ctx.decide busy (camelRun's 429) is treated as 'no answer': the name goes out unchecked", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    let asked = 0;
    rig.decide = async () => { asked++; throw new Error("The AI service is busy; try again in a moment"); };
    const run = await rig.member("join", { user: who(1, "Rude Name") });
    const card = sent(run, WELCOME)[0];
    see(`decide asked ${asked}; card: ${textOf(card).split("\n")[0]}`);
    if (/Welcome, Rude Name!/.test(textOf(card))) finding("names.ts:38 catch-all: a busy ctx.decide posts the name unchecked, with a ping; it should wait (flush again in 30 s) and only a budget error falls back to the pattern");
  } finally { rig.close(); }
});

test("3. a busy listMembers in setup's probe says joins don't arrive, for a day", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    rig.refusals.set("listMembers", BACKLOG);
    const run = await rig.command("welcome setup");
    const text = textOf(lastMessage(run));
    see(`joins=${state(rig).joins}; checklist starts: ${text.split("\n").find((line: string) => /Joins|Discord isn't telling/.test(line))}`);
    if (state(rig).joins === "no") finding("setup.ts:26: any listMembers error (a busy one too) sets joins 'no' for a day: the checklist and /settings show the no-joins warning, and I agree starts welcoming");
  } finally { rig.close(); }
});

test("4. a busy Say hi edit is dropped: no hi timer, the greeter never shows", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0];
    rig.refusals.set("edit", SLOW);
    const hi = await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo });
    see(`reply: ${textOf(lastMessage(hi))}; hi timers: ${JSON.stringify(timers(rig, "hi"))}`);
    rig.refusals.delete("edit");
    const later = await fire(rig, "hi");
    const edits = called(later, "edit").length;
    if (!timers(rig, "hi").length && edits === 0) finding("hi.ts:46: a busy edit is only logged, and edited/hiDue are already saved, so 'Bo said hi' never reaches the card (no retry)");
  } finally { rig.close(); }
});

test("5. a quick leaver's card delete that is busy: the card stays for good", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0];
    rig.refusals.set("delete", BACKLOG);
    const gone = await rig.member("leave", { user: cy });
    rig.refusals.delete("delete");
    const kept = rig.query("select count(*) as n from welcome_cards where message_id = ?", card)[0].n;
    see(`leave ok=${gone.outcome.ok}; card row kept=${kept}; timers: ${JSON.stringify(rig.query("select kind, key from core_timers where module = 'welcome'"))}`);
    if (!kept) finding("batch.ts:120-121: the card row is deleted before a busy delete, which is only logged: a join-and-leave spammer's card (name, ping, avatar) stays in #welcome for good");
  } finally { rig.close(); }
});

test("6. a busy getServer at a quiet-spell join undoes the whole join (roles already given)", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { autoRoles: [IDS.roleA], logChannel: LOG });
    rig.refusals.set("getServer", BACKLOG);
    const run = await rig.member("join", { user: cy });
    rig.refusals.delete("getServer");
    const row = rig.query("select * from welcome_joins where user_id = ?", cy.id)[0];
    const roles = called(run, "addRole").length;
    see(`outcome ok=${run.outcome.ok} error=${run.outcome.error ?? ""}; roles given=${roles}; join row=${JSON.stringify(row ?? null)}; flush timers=${JSON.stringify(timers(rig, "flush"))}; logs: ${run.logs?.filter((l: any) => /welcome/.test(JSON.stringify(l))).map((l: any) => JSON.stringify(l)).slice(0, 2)}`);
    if (!row) finding("batch.ts:57 (flush from welcome()): getServer throws busy inside the member event: core undoes the module's writes and member events never re-run, so Cy has the role but no row, no card, no log line");
    // The same from a leave: a waiting person who leaves while goodbye's getServer is busy stays 'waiting', then is welcomed.
  } finally { rig.close(); }
});

test("7. a goodbye for someone never welcomed: their name was never checked", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    world.members = 20_000;
    setWelcome(rig, { goodbye: true });
    rig.decide = async (request: any) => ({ results: request.items.map(() => ({ answers: { unfit: { type: "noul", noul: 0.99 } } })) });
    patch(rig, { lastCard: Date.now() - 60_000, count: 20_000 });
    const spam = who(7, "Buy followers cheap");
    await rig.member("join", { user: spam });
    see(`waiting: ${JSON.stringify(rig.query("select state from welcome_joins where user_id = ?", spam.id))}; flush due in ${Math.round((timers(rig, "flush")[0]?.due - Date.now()) / 60_000)} min`);
    rig.exec("update welcome_joins set joined_at = ? where user_id = ?", Date.now() - 11 * 60_000, spam.id);
    const bye = await rig.member("leave", { user: spam });
    const words = sent(bye, WELCOME).map((m: any) => (typeof m === "string" ? m : textOf(m)));
    see(`goodbye: ${JSON.stringify(words)}`);
    if (words.some((w: string) => /Buy followers/.test(w))) finding("join.ts:94: a goodbye goes out for someone still waiting (or 'quiet', waiting for rules or verification), whose name was never checked: a big server's 15-minute batch makes that common");
  } finally { rig.close(); }
});

test("8. a rejoiner who leaves within 10 minutes takes down the card from their first stay", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const card = sentIds(await rig.member("join", { user: cy }), WELCOME)[0];
    await rig.click("welcome:hi", { messageId: card, channel: WELCOME, user: bo });
    rig.exec("update welcome_joins set joined_at = ?, welcomed_at = ? where user_id = ?", Date.now() - 2 * DAY, Date.now() - 2 * DAY, cy.id);
    await rig.member("leave", { user: cy });
    await rig.member("join", { user: cy });
    const gone = await rig.member("leave", { user: cy });
    see(`deleted: ${JSON.stringify(called(gone, "delete").map((c: any) => c.args[1]))} (the 2-day-old card was ${card})`);
    if (called(gone, "delete").some((c: any) => c.args[1] === card)) finding("join.ts:83-85: 'quick' is measured from the rejoin, so the 2-day-old card (with its Say hi greeters) is deleted; only take someone off a card posted in this stay (welcomed_at >= joined_at)");
  } finally { rig.close(); }
});

test("9. the hourly sweep reads every server's whole state: 500 servers with 15 long rules pass the 1 MB result", { timeout: 120_000 }, async () => {
  const rig = await open();
  try {
    const rules = Array.from({ length: 15 }, (_, at) => `${at + 1}. ${"x".repeat(195)}`);
    for (let at = 0; at < 500; at++) {
      rig.exec("insert into welcome_state (guild_id, data) values (?, ?)", `9${String(at).padStart(17, "0")}`, JSON.stringify({ count: 10, rules, notes: {} }));
    }
    rig.exec("insert into welcome_joins (guild_id, user_id, joined_at, name, avatar, state) values (?, ?, ?, 'Old', null, 'welcomed')", A, "300000000000000299", Date.now() - 30 * DAY);
    const run = await rig.schedule("core:sweep");
    const old = rig.query("select count(*) as n from welcome_joins where user_id = '300000000000000299'")[0].n;
    const failed = rig.query("select what, detail from core_failures where module = 'welcome'");
    see(`sweep ok=${run.outcome.ok}; welcome failures: ${JSON.stringify(failed)}; a 30-day-old join row kept=${old}`);
    if (old) finding("store.ts:144 allStates selects every state's whole JSON (rules and notes included); past 1 MB the sweep throws, so sweepOld never runs and names and avatars outlive their 7 days. Select guild_id with json_extract of batchDue and logDue, where either is overdue");
  } finally { rig.close(); }
});

test("10. setup's test card: a busy delete is swallowed, the test card stays", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const setup = await rig.command("welcome setup");
    const id = [...setup.actions].reverse().find((a: any) => a.type === "reply").id;
    const test = await rig.click("welcome:su:test", { messageId: id });
    const card = sentIds(test, WELCOME)[0];
    see(`test card ${card}: ${textOf(sent(test, WELCOME)[0]).split("\n").slice(0, 3).join(" / ")}`);
    rig.refusals.set("delete", SLOW);
    const timed = await fire(rig, "test");
    rig.refusals.delete("delete");
    see(`timer run ok=${timed?.outcome.ok}; test timers left=${timers(rig, "test").length}`);
    if (!timers(rig, "test").length) finding("index.ts:121: the test timer's delete swallows busy, so the test card stays in #welcome; let isBusy throw (core re-runs a busy timer 30 s later)");
  } finally { rig.close(); }
});

test("11. the Start here card: a busy edit after a rule change is never retried", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    const setup = await rig.command("welcome setup", {}, { channel: IDS.general });
    const id = [...setup.actions].reverse().find((a: any) => a.type === "reply").id;
    await rig.click("welcome:su:start", { messageId: id });
    rig.refusals.set("edit", SLOW);
    await rig.click("welcome:ru:common", { messageId: id });
    rig.refusals.delete("edit");
    const later = await fire(rig, "start", "flush", "log");
    see(`timers after: ${JSON.stringify(rig.query("select kind from core_timers where module = 'welcome'"))}; edits later=${later ? called(later, "edit").length : 0}`);
    finding("start.ts:35 and picker.ts:143: a busy edit of the Start here card or a posted menu is only logged; the card shows no Rules button until some other change (set a retry timer)");
  } finally { rig.close(); }
});

test("12. queries: a quiet-spell join, a join while a batch waits, a menu press", { timeout: 60_000 }, async () => {
  const rig = await open();
  try {
    setWelcome(rig, { logChannel: LOG });
    const first = await rig.member("join", { user: cy });
    patch(rig, { lastCard: Date.now() - 5_000 });
    const second = await rig.member("join", { user: who(12, "Dee") });
    const third = await rig.member("join", { user: who(13, "Eve") });
    const leave = await rig.member("leave", { user: who(13, "Eve") });
    see(`queries: quiet join ${first.sql.length}, batch join ${second.sql.length} / ${third.sql.length}, leave ${leave.sql.length}`);
    see(`quiet join SQL: ${first.sql.map((s: any) => String(s.sql ?? s).slice(0, 60)).join(" | ")}`);
    const message = await rig.message("hello there");
    see(`a message event: ${message.sql.length} queries, Discord calls ${message.calls.length}`);
    const list = await rig.command("welcome menu");
    const listId = [...list.actions].reverse().find((a: any) => a.type === "reply").id;
    const made = await rig.click("welcome:mn:new", { messageId: listId, values: ["colors"] });
    const menuId = String(components(lastMessage(made)).find((c: any) => String(c.customId).endsWith(":post"))!.customId).split(":")[2];
    const posted = await rig.click(`welcome:mb:${menuId}:post`, { messageId: listId });
    const postId = posted.actions.find((a: any) => a.type === "send").id;
    const red = components(sent(posted)[0])[0];
    const press = await rig.click(String(red.customId), { messageId: postId, user: bo });
    see(`a menu press: ${press.sql.length} queries (${press.sql.filter((s: any) => /welcome_menus/.test(String(s.sql ?? s))).length} reads of welcome_menus), Discord calls ${press.calls.map((c: any) => c.method).join(", ")}`);
  } finally { rig.close(); }
});
