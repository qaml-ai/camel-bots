// The verification template (templates/lib/verification/, docs/templates/verification.md): its acceptance scenarios
// (section 13), run through the real runtime as a preview runs a bot (tests/template-harness.ts). Numbers in the test
// names are the spec's scenarios. Time moves by changing the bot's rows (rig.exec) and firing its timers (fire, drain);
// nothing sleeps. Bo and Cy are members, Ada owns the server and is its staff. CHANNELS and KICKS come on by changing
// the bot's copy of config.ts, as a bot built with them would have it, and a probe module logs the bus events.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { CAMEL_APP_RULES, camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { kickBanLimit } from "../templates/lib/core/guard.ts";
import { TEXT } from "../templates/lib/verification/config.ts";
import { kickLimitWords } from "../templates/lib/verification/kicks.ts";
import type { ChannelInfo, DecisionItem, GuildMember } from "../src/types.ts";
import { BUNDLE_BUDGET, bundleSize, checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const DAY = 86_400_000, MINUTE = 60_000;
/** #general holds the panel (setup runs there), #levels is the staff channel, #spam the log channel. */
const VERIFY = IDS.general, STAFF = IDS.levels, LOGS = IDS.spam;
type User = Person & { avatar?: string };
const ada: User = { id: IDS.ada, name: "Ada", avatar: "https://cdn.discordapp.com/avatars/300000000000000001/a.png" };
const bo: User = { id: IDS.bo, name: "Bo", avatar: "https://cdn.discordapp.com/avatars/300000000000000002/a.png" };
const cy: User = { id: IDS.cy, name: "Cy", avatar: "https://cdn.discordapp.com/avatars/300000000000000003/a.png" };

/** A Discord account made `days` ago: Discord puts its time in the id (a few ms of jitter keeps each id unique). */
let serial = 0;
const EPOCH = 1_420_070_400_000;
function account(days: number, name: string): User {
  serial += 1;
  const at = BigInt(Date.now() - days * DAY - EPOCH) + BigInt(serial);
  return { id: String((at << 22n) | BigInt(serial)), name, avatar: "https://cdn.discordapp.com/avatars/1/a.png" };
}
/** Someone who joined after setup: their join time is now, later than started_at. */
const joinedNow = (user: User) => { JOINED.set(user.id, Date.now() + 1); return user; };

// What fetchMember says of someone's join time (the rig's is always 30 days ago), or null: not in the server.
const JOINED = new Map<string, number | null>();
const fetchMember = RecordingDiscordHost.prototype.fetchMember;
/** The host as BotHost types it: fetchMember says null for someone not in the server (the rig's always finds them). */
const host: { fetchMember(guild: string, user: string): Promise<GuildMember | null> } = RecordingDiscordHost.prototype;
host.fetchMember = async function (this: RecordingDiscordHost, guild: string, user: string) {
  const joined = JOINED.get(user);
  if (joined === null) return null;
  const member = await fetchMember.call(this, guild, user);
  return { ...member, ...(joined === undefined ? {} : { joinedAt: joined }) };
};
/** Whether the app hears joins: without Discord's Server Members intent, listMembers throws. */
let noIntent = false;
const listMembers = RecordingDiscordHost.prototype.listMembers;
RecordingDiscordHost.prototype.listMembers = async function (this: RecordingDiscordHost, guild: string | null, options: { limit: number; after?: string }) {
  if (noIntent) throw new Error("Missing Access: the app doesn't have Discord's Server Members intent");
  return listMembers.call(this, guild, options);
};
// The test server's channels for the CHANNELS tests: #general with an @everyone overwrite, #spam private already.
const FIXTURE = new Map<string, Partial<ChannelInfo>>();
const getChannel = RecordingDiscordHost.prototype.getChannel;
RecordingDiscordHost.prototype.getChannel = async function (this: RecordingDiscordHost, channel: string) {
  const known = FIXTURE.get(channel);
  if (!known) return getChannel.call(this, channel);
  return { id: channel, guild: IDS.guildA, name: "channel", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [], ...known } as ChannelInfo;
};
const listChannels = RecordingDiscordHost.prototype.listChannels;
RecordingDiscordHost.prototype.listChannels = async function (this: RecordingDiscordHost, guild: string | null) {
  if (!FIXTURE.size) return listChannels.call(this, guild);
  const base = await listChannels.call(this, guild).catch(() => [] as ChannelInfo[]);
  const extra = [...FIXTURE].filter(([id]) => !base.some((listed: ChannelInfo) => listed.id === id))
    .map(([id, info], index) => ({ id, guild: IDS.guildA, name: "channel", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 50 + index, overwrites: [], ...info } as ChannelInfo));
  return [...base, ...extra];
};
test.beforeEach(() => { JOINED.clear(); FIXTURE.clear(); noIntent = false; });

const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply") as Array<{ id: string; message: unknown }>;
const sends = (run: Run, channel?: string) => run.actions.filter(action => action.type === "send" && (channel === undefined || action.channel === channel)) as Array<{ id: string; channel: string; message: unknown }>;
const edits = (run: Run) => run.actions.filter(action => action.type === "edit") as Array<{ messageId: string; message: unknown }>;
/** What a run answered: its last reply, else the last card it showed (sent or edited in place). */
const answer = (run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  return textOf(reply && "message" in reply ? reply.message : lastMessage(run));
};
const privateAnswer = (run: Run) => ([...run.actions].reverse().find(action => action.type === "reply") as { message?: { ephemeral?: boolean } } | undefined)?.message?.ephemeral === true;
const replyId = (run: Run) => {
  const reply = replies(run)[0];
  assert.ok(reply, `nothing was replied: ${answer(run)}`);
  return reply.id;
};
/** The id of the message a run showed: its reply, else the card it edited in place. */
const shown = (rig: TemplateRig, run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  if (reply) return reply.id;
  const edit = [...run.actions].reverse().find(action => action.type === "edit");
  return edit ? edit.messageId : rig.lastMessageId(run);
};
const sentText = (run: Run, channel?: string) => sends(run, channel).map(action => textOf(action.message)).join("\n---\n");
const allPosts = (rig: TemplateRig, channel: string) => rig.runs.flatMap(run => sends(run, channel).map(action => textOf(action.message))).join("\n");

/** The module's settings in guild A, as /settings stores them; and General's (staff roles). */
function configure(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'verification'", IDS.guildA);
  const merged = { ...(row ? JSON.parse(row.value) as Record<string, unknown> : {}), ...values };
  rig.exec("insert into core_settings (guild, module, value) values (?, 'verification', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(merged));
}
function general(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core'", IDS.guildA);
  const merged = { ...(row ? JSON.parse(row.value) as Record<string, unknown> : {}), ...values };
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(merged));
}
/** /settings, on the Verification page (the panel opens on General because core has the staff roles). */
async function settingsPage(rig: TemplateRig): Promise<string> {
  const panel = await rig.command("settings");
  ok(panel);
  const chosen = await rig.click("core:s:go", { values: ["verification"], messageId: replyId(panel) });
  ok(chosen);
  return answer(chosen);
}
const verifiedRole = (rig: TemplateRig) => {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'verification'", IDS.guildA);
  return row ? (JSON.parse(row.value) as { verifiedRole?: string }).verifiedRole : undefined;
};
type ServerRow = { started_at: number; panel_message: string; panel_channel: string; verify_channel: string; made_channel: number; step2_at: number | null; hidden: number; give_total: number; plan: string | null };
const server = (rig: TemplateRig) => rig.query<ServerRow>("select * from verification_servers where guild_id = ?", IDS.guildA)[0];
type MemberRow = { status: string; via: string; rules_at: number | null; break_until: number; review_message: string | null; deny_reason: string | null; left_at: number | null };
const member = (rig: TemplateRig, user: User) => rig.query<MemberRow>("select * from verification_members where guild_id = ? and user_id = ?", IDS.guildA, user.id)[0];
const hasRole = (rig: TemplateRig, user: User, role: string) => rig.roles.get(user.id)?.has(role) === true;
const problem = (rig: TemplateRig, purpose: string) => rig.query<{ detail: string }>("select detail from core_problems where module = 'verification' and purpose = ?", purpose)[0];
const timerDue = (rig: TemplateRig, module: string, kind: string, key: string) =>
  rig.query<{ due: number }>("select due from core_timers where module = ? and kind = ? and key = ?", module, kind, key)[0]?.due;

/**
 * A bot of the module (config.ts lines changed as asked) and a probe module beside it, which logs the bus events
 * verification emits and starts or ends raid mode as another module (moderation) would.
 */
const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe",
  manifest: { commands: [{ name: "raid", group: "probe", description: "Start raid mode" }, { name: "end", group: "probe", description: "End raid mode" }] },
  on: {
    "verification:verified": (data, ctx, core) => { core.log("verified " + JSON.stringify(data)); },
    "raid:started": (data, ctx, core) => { core.log("raid started " + JSON.stringify(data)); },
  },
  async command(event, ctx, core) {
    if (event.name === "raid") await core.raid.start(event.guild!, { by: "moderation", reason: "A wave of messages.", force: true });
    if (event.name === "end") await core.raid.end(event.guild!, event.user.id);
    await ctx.reply("ok");
  } });`;

async function start(options: { config?: Array<[string, string]> } = {}): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["verification"]);
  for (const [from, to] of options.config ?? []) {
    assert.ok(files["lib/verification/config.ts"]!.includes(from), `config.ts has ${from}`);
    files["lib/verification/config.ts"] = files["lib/verification/config.ts"]!.replace(from, to);
  }
  files["lib/probe/index.ts"] = PROBE;
  files["bot.ts"] = botTs([...modules, "probe"]);
  const rig = await TemplateRig.start(files, pool);
  // The first event makes the tables, so a test can set settings and rows straight away.
  ok(await rig.command("help"));
  return rig;
}
const CHANNELS_ON: Array<[string, string]> = [["export const CHANNELS: boolean = false;", "export const CHANNELS: boolean = true;"]];
const KICKS_ON: Array<[string, string]> = [["export const KICKS: boolean = false;", "export const KICKS: boolean = true;"]];

/** `/verify setup` in #verify, then the step 1 button (Set up here, or with CHANNELS Make #verify / Use this channel). */
async function setUp(rig: TemplateRig, options: { step?: string; channel?: string; user?: User } = {}) {
  const channel = options.channel ?? VERIFY;
  const user = options.user ?? ada;
  const asked = await rig.command("verify setup", {}, { channel, ...(user.id === IDS.ada ? {} : { user }) });
  ok(asked);
  const cardId = replyId(asked);
  const step = options.step ?? "here";
  const done = await rig.click(`verification:setup:${step}:${user.id}`, { messageId: cardId, channel, ...(user.id === IDS.ada ? {} : { user }) });
  ok(done);
  return { asked, done, cardId, role: verifiedRole(rig), panel: server(rig)! };
}

/** A press of the panel's Verify button, as someone pressing it a while after their last press (core's cooldown cleared). */
function press(rig: TemplateRig, user: User, options: { channel?: string } = {}): Promise<Run> {
  rig.exec("delete from core_cooldowns where module = 'verification'");
  return rig.click("verification:go", { user, channel: options.channel ?? VERIFY });
}

type Attempt = { id: string; expected: number; kind: string; made_at: number };
const attemptOf = (rig: TemplateRig, user: User) => rig.query<Attempt>("select id, expected, kind, made_at from verification_attempts where guild_id = ? and user_id = ?", IDS.guildA, user.id)[0];
/** A tap on the emoji card: the answer is in the attempt row, so `wrong` picks another. Two seconds pass, unless `fast`. */
async function tap(rig: TemplateRig, user: User, run: Run, options: { wrong?: boolean; fast?: boolean } = {}): Promise<Run> {
  const attempt = attemptOf(rig, user);
  assert.ok(attempt, `no attempt to tap: ${answer(run)}`);
  if (!options.fast) rig.exec("update verification_attempts set made_at = made_at - 3000 where guild_id = ? and user_id = ?", IDS.guildA, user.id);
  const place = options.wrong ? (attempt.expected + 1) % 5 : attempt.expected;
  return rig.click(`verification:pick:${attempt.id}:${place}`, { user, messageId: shown(rig, run), channel: VERIFY });
}
/** The Answer form on the question card, submitted with `text`. */
async function answerQuestion(rig: TemplateRig, user: User, run: Run, text: string): Promise<Run> {
  const attempt = attemptOf(rig, user);
  assert.ok(attempt && attempt.kind === "question", `no question to answer: ${answer(run)}`);
  return rig.click(`verification:answer:${attempt.id}`, { user, messageId: shown(rig, run), modal: "verification-answer", fields: { answer: text }, channel: VERIFY });
}

/** ctx.decide's answers by question id (else 0.01, "no"), and every item it was asked. */
function decisions(rig: TemplateRig, scores: Record<string, number> = {}) {
  const asked: DecisionItem[] = [];
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: scores[id] ?? 0.01 }])) });
  rig.decide = async request => {
    asked.push(...("items" in request ? request.items : [request]));
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  return { asked, scores };
}
const busy = (rig: TemplateRig) => { rig.decide = async () => { throw new Error("The AI service is busy; try again in a moment"); }; };
const overBudget = (rig: TemplateRig) => { rig.decide = async () => { throw new Error("This bot has used today's AI budget ($5); it resets at midnight UTC"); }; };

/** Run the queue's jobs (core's drain timer) until nothing waits. */
async function drain(rig: TemplateRig): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < 10; i++) {
    const [row] = rig.query<{ n: number }>("select count(*) as n from core_queue");
    if (!row || row.n === 0) break;
    // A test drains when it wants the work done, so nothing waits: the queue's timer comes due now.
    rig.exec("update core_queue set not_before = 0");
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now());
    rig.alarms.set("core:timer", Date.now() + 100);
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
/** Fire one timer now (core's alarm comes early, as a preview's does), whatever it was set for. */
async function fire(rig: TemplateRig, module: string, kind: string, key: string): Promise<Run> {
  const due = Date.now() + 1_000;
  rig.exec("update core_timers set due = ? where module = ? and kind = ? and key = ?", due, module, kind, key);
  rig.alarms.set("core:timer", due);
  const run = await rig.alarm();
  assert.ok(run, "core's alarm wasn't set");
  ok(run);
  return run;
}
/** A member joining the server now (so they joined after setup). */
function join(rig: TemplateRig, user: User): Promise<Run> {
  joinedNow(user);
  return rig.member("join", { user });
}
const reviewCards = (run: Run, channel: string) => sends(run, channel).filter(action => /is waiting to get in/.test(textOf(action.message)));
const alertCards = (run: Run, channel?: string) => sends(run, channel).filter(action => /🚨 Raid mode is on/.test(textOf(action.message)));
const reviewText = (run: Run, channel: string, user: User) => {
  const found = reviewCards(run, channel).find(action => textOf(action.message).includes(`### ${user.name} is waiting`));
  assert.ok(found, `no review card for ${user.name}: ${answer(run)}`);
  return found;
};
const verifiedEvents = (run: Run) => run.logs.flatMap(line => {
  const found = line.match(/verified (\{.*\})/);
  return found ? [JSON.parse(found[1]!) as { guild: string; user: { id: string }; via: string; newHere: boolean }] : [];
});

// The module's clean check, size and command budget are asserted for every catalogue entry by tests/templates.test.ts,
// which the catalogue now includes this module in; repeating the assembly and bundle here cost a minute of CI on its own.

test("1-2: before setup nothing changes and /settings says so; Set up here makes Verified, gives it to the owner, and posts the panel where setup ran", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    // 1. No setup: a press says so, /settings says how to start, and nothing exists.
    assert.match(answer(await press(rig, joinedNow(bo))), /Verification isn't set up here yet\. Ask a staff member\./);
    assert.match(await settingsPage(rig), /Not set up yet\. Run \/verify setup in the channel where the Verify button should go\./);
    assert.equal(rig.query("select * from verification_servers").length, 0);
    assert.equal(rig.query("select * from verification_members").length, 0);

    // 2. Set up here: a "Verified" role with View Channels, the test give, and the panel in #general; no channel changed.
    const { asked, done, role, panel } = await setUp(rig);
    assert.ok(role);
    assert.equal(privateAnswer(asked), true);
    const made = calls(done, "createRole");
    assert.equal(made.length, 1);
    assert.deepEqual((made[0]!.args[0] as { name: string; permissions: string[] }).name, "Verified");
    assert.deepEqual((made[0]!.args[0] as { permissions: string[] }).permissions, ["view"]);
    assert.ok(hasRole(rig, ada, role!), "the test gave the owner the role");
    assert.equal(panel.panel_channel, VERIFY);
    assert.equal(panel.started_at > 0, true);
    assert.ok(sends(done, VERIFY).some(action => /Welcome to Test server/.test(textOf(action.message))));
    assert.match(answer(done), /Made <@&\d+>, with View Channels on\.[\s\S]*Gave you <@&\d+> as a test\. It worked\.[\s\S]*Posted the Verify button here\./);
    assert.equal(calls(done, "setPermissions").length, 0, "no channel's permissions changed");
    assert.equal(calls(done, "createChannel").length, 0);
    assert.equal(rig.query("select * from verification_locks").length, 0);
  } finally { rig.close(); }
});

test("3, 5, 32: a role-order problem shows on step 1 and stays ⬜; I've done it sets step 2 and started_at; an admin who isn't the owner may set up, another member may not", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    // 3. The bot's role below Verified: the test give is refused, and the fix is shown where it happened.
    rig.botRole = { id: "100000000000000010", name: "camel", position: 1 };
    const asked = await rig.command("verify setup");
    const refused = await rig.click(`verification:setup:here:${IDS.ada}`, { messageId: replyId(asked) });
    ok(refused);
    assert.match(answer(refused), /I couldn't give you <@&\d+>\. In Server Settings > Roles, drag the bot's role above <@&\d+>, and check it has Manage Roles\./);
    assert.ok(!/Posted the Verify button here\./.test(answer(refused)));
    assert.equal(rig.query("select * from verification_servers").length, 0, "step 1 isn't done: no panel or gate stored");
    assert.ok(verifiedRole(rig), "the role is saved, so the fix can be tried again");

    // 32. An admin who isn't the owner, with no staff roles: their own card works; another member's press is refused.
    rig.botRole = undefined;
    rig.exec("delete from core_settings where module = 'verification'");
    const admin = await rig.command("verify setup", {}, { user: cy, permissions: ["manageServer"] });
    ok(admin);
    const adminCard = replyId(admin);
    assert.match(answer(admin), /Staff roles \(who may let people in\) are set in \/settings > General\. Until then, only the server's owner can\./);
    assert.match(answer(await rig.click(`verification:setup:here:${IDS.cy}`, { messageId: adminCard, user: bo })), /This setup card is someone else's\. Run setup to get your own\./);
    const theirs = await rig.click(`verification:setup:here:${IDS.cy}`, { messageId: adminCard, user: cy, permissions: ["manageServer"] });
    ok(theirs);
    assert.match(answer(theirs), /Posted the Verify button here\./);

    // 5. I've done it: step 2 is ✅ and started_at is that moment.
    const step2 = await rig.click(`verification:setup:how:${IDS.cy}`, { messageId: adminCard, channel: VERIFY, user: cy, permissions: ["manageServer"] });
    ok(step2);
    assert.match(answer(step2), /### Hide the rest of the server/);
    const heads = await rig.click(`verification:setup:heads:${IDS.cy}`, { messageId: shown(rig, step2), channel: VERIFY, user: cy, permissions: ["manageServer"] });
    ok(heads);
    assert.match(answer(heads), /We've added verification to keep out spam accounts\. If the server looks empty, open #verify and press Verify\./);
    const before = Date.now();
    const done = await rig.click(`verification:setup:done:${IDS.cy}`, { messageId: shown(rig, step2), channel: VERIFY, user: cy, permissions: ["manageServer"] });
    ok(done);
    assert.match(answer(done), /✅ \*\*2\. Hide the rest\.\*\*/);
    assert.ok(server(rig)!.step2_at! >= before);
    assert.ok(server(rig)!.started_at >= before);
  } finally { rig.close(); }
});

test("a demoted manager's own setup card checks their permissions again on every press", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const asked = await rig.command("verify setup", {}, { user: cy, permissions: ["manageServer"] });
    ok(asked);
    const messageId = replyId(asked);
    const saved = () => rig.query("select * from core_settings where guild = ? order by module", IDS.guildA);
    const before = saved();
    for (const step of ["here", "staff"]) {
      const demoted = await rig.click(`verification:setup:${step}:${cy.id}`, {
        messageId, user: cy, permissions: ["manageMessages"], ...(step === "staff" ? { values: [STAFF] } : {}),
      });
      ok(demoted);
      assert.equal(answer(demoted), TEXT.setupNeedsManager);
      assert.deepEqual(calls(demoted, "createRole"), []);
      assert.deepEqual(sends(demoted), []);
      assert.deepEqual(rig.query("select * from verification_servers"), []);
      assert.deepEqual(saved(), before);
    }
    const restored = await rig.click(`verification:setup:here:${cy.id}`, { messageId, user: cy, permissions: ["administrator"] });
    ok(restored);
    assert.ok(verifiedRole(rig));
    assert.match(answer(restored), /Posted the Verify button here\./);
    assert.ok(server(rig)!.panel_message);
  } finally { rig.close(); }
});

test("11-12, 15-16: a fresh member taps the emoji and is in (with the log and verification:verified), a wrong tap adds the question, a second press waits, and a new account's answer passes", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { logChannel: LOGS });
    const { asked } = decisions(rig, { genuine: 0.95 });
    const newbie = joinedNow(account(3 * 365, "Newbie"));

    // 11. The card names one emoji among five; tapping it gives the role, the log says how, and the bus says so.
    const card = await press(rig, newbie);
    assert.match(answer(card), /### Quick check[\s\S]*Tap the \*\*\w+\*\*\./);
    assert.equal(components(lastMessage(card)).filter(found => String(found.customId).startsWith("verification:pick:")).length, 5);
    assert.equal(privateAnswer(card), true);
    const passed = await tap(rig, newbie, card);
    assert.match(answer(passed), /### You're in! 🎉/);
    assert.ok(hasRole(rig, newbie, role!));
    assert.equal(member(rig, newbie)!.status, "verified");
    assert.equal(member(rig, newbie)!.via, "emoji");
    assert.match(allPosts(rig, LOGS), /✅ <@\d+> verified by tapping the emoji\. Account made 3 years ago\./);
    assert.ok(rig.runs.flatMap(verifiedEvents).some(event => event.user.id === newbie.id && event.via === "emoji" && event.newHere === true));
    assert.match(answer(await press(rig, newbie)), /You're already verified\. 👍/);

    // 15. Two presses a second apart: the second says one moment, and starts no new check.
    joinedNow(bo);
    const first = await rig.click("verification:go", { user: bo });
    ok(first);
    const attempt = attemptOf(rig, bo);
    assert.match(answer(await rig.click("verification:go", { user: bo })), /One moment\. Press again in a few seconds\./);
    assert.equal(attemptOf(rig, bo)!.id, attempt!.id);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from verification_events where kind = 'start' and user_id = ?", bo.id)[0]!.n, 1);

    // 12. A wrong tap once, then right: the question card, because they missed once.
    const missed = await tap(rig, bo, first, { wrong: true });
    assert.match(answer(missed), /Not quite\. Here's a new set\. Tap the \*\*\w+\*\*\./);
    const right = await tap(rig, bo, missed);
    assert.match(answer(right), /### One more thing[\s\S]*You missed once, so we ask one quick question\./);

    // 16. An account 2 days old answers the question and passes, and the log has the answer.
    const young = joinedNow(account(2, "Young"));
    const youngCard = await press(rig, young);
    assert.match(answer(youngCard), /Tap the \*\*\w+\*\*\./);
    const question = await tap(rig, young, youngCard);
    assert.match(answer(question), /Your account is new, so we ask one quick question\./);
    assert.match(answer(await answerQuestion(rig, young, question, "my cousin plays here, I like the builds")), /You're in! 🎉/);
    assert.ok(hasRole(rig, young, role!));
    assert.equal(member(rig, young)!.via, "question");
    assert.match(allPosts(rig, LOGS), /verified with an answer\. They wrote “my cousin plays here, I like the builds”\./);
    assert.ok(asked.length >= 2, "the answer (and the name) were judged");
  } finally { rig.close(); }
});

test("4, 19-22: an existing role counts, members from before setup and members coming back get in with one tap, an already verified press changes nothing, and agreeing to the rules is stored", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    // 4. A server's own @Member: no role is made, and the people who hold it are already verified.
    const asked = await rig.command("verify setup");
    const picked = await rig.click(`verification:setup:role:${IDS.ada}`, { messageId: replyId(asked), values: [IDS.roleB] });
    ok(picked);
    assert.equal(calls(picked, "createRole").length, 0);
    assert.match(answer(picked), /Members who already have <@&400000000000000002> count as verified\./);
    assert.equal(verifiedRole(rig), IDS.roleB);
    rig.roles.set(bo.id, new Set([IDS.roleB]));
    joinedNow(bo);
    assert.match(answer(await press(rig, bo)), /You're already verified\. 👍/);

    // Start over with the module's own role and a log channel, for the one-tap paths.
    rig.roles.clear();
    rig.exec("delete from core_settings where module = 'verification'");
    rig.exec("delete from verification_servers");
    const { role } = await setUp(rig);
    configure(rig, { logChannel: LOGS });
    decisions(rig);

    // 19. Someone who joined before started_at: one step, no check, newHere false.
    const old = account(3 * 365, "Old");
    JOINED.set(old.id, Date.now() - 30 * DAY);
    const before = await press(rig, old);
    assert.match(answer(before), /You're in\. Thanks for being here before verification started\./);
    assert.ok(hasRole(rig, old, role!));
    assert.equal(member(rig, old)!.via, "before-setup");
    assert.ok(verifiedEvents(before).some(event => event.user.id === old.id && event.newHere === false));
    assert.match(allPosts(rig, LOGS), /↩️ <@\d+> was here before verification and got in with one tap\./);

    // 20. Verified before, left and came back (their role gone): one step, Welcome back!
    const back = joinedNow(account(3 * 365, "Back"));
    assert.match(answer(await tap(rig, back, await press(rig, back))), /You're in! 🎉/);
    rig.roles.set(back.id, new Set());
    JOINED.set(back.id, null);
    ok(await rig.member("leave", { user: back }));
    joinedNow(back);
    const again = await press(rig, back);
    assert.match(answer(again), /Welcome back! You're in\./);
    assert.equal(member(rig, back)!.via, "returning");
    assert.ok(hasRole(rig, back, role!));

    // 21. Already verified: nothing changes.
    const rolesBefore = [...(rig.roles.get(back.id) ?? [])];
    const already = await press(rig, back);
    assert.match(answer(already), /You're already verified\. 👍/);
    assert.equal(calls(already, "addRole").length, 0);
    assert.deepEqual([...(rig.roles.get(back.id) ?? [])], rolesBefore);

    // 22. Agree to the rules: the card shows them, one tap agrees, and rules_at is stored.
    configure(rig, { agreeRules: true });
    const rules = joinedNow(account(3 * 365, "Rules"));
    const card = await press(rig, rules);
    assert.match(answer(card), /Be kind\. No spam, ads or scams\./);
    assert.match(answer(card), /Tap the \*\*\w+\*\* to agree to the rules and get in\./);
    ok(await tap(rig, rules, card));
    assert.ok(member(rig, rules)!.rules_at! > 0);
  } finally { rig.close(); }
});

test("13-14, 25: three wrong taps are a ten-minute break (and the next press says why), a tap 0.3 s after the card asks the question, and a step 16 minutes old has expired", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    decisions(rig);
    const unlucky = joinedNow(account(3 * 365, "Unlucky"));

    // 13. One miss, two, then the third reply is the break; a press within it says when they may try.
    let run = await press(rig, unlucky);
    run = await tap(rig, unlucky, run, { wrong: true });
    run = await tap(rig, unlucky, run, { wrong: true });
    run = await tap(rig, unlucky, run, { wrong: true });
    assert.match(answer(run), /That's three misses\. Take a short break and try again in 10 minutes\./);
    assert.ok(member(rig, unlucky)!.break_until > Date.now());
    assert.ok(!hasRole(rig, unlucky, role!));
    assert.match(answer(await press(rig, unlucky)), /Take a short break\. You can try again <t:\d+:R>\./);
    rig.exec("update verification_members set break_until = 0 where user_id = ?", unlucky.id);
    assert.match(answer(await press(rig, unlucky)), /### Quick check/);

    // 14. A tap 0.3 s after the card is made isn't a pass: they get the question (and the fast signal).
    const script = joinedNow(account(3 * 365, "Script"));
    const card = await press(rig, script);
    const quick = await tap(rig, script, card, { fast: true });
    assert.match(answer(quick), /### One more thing[\s\S]*We ask everyone one quick question\./);
    assert.ok(!hasRole(rig, script, role!));

    // 25. A step made 16 minutes ago: expired, press again.
    rig.exec("update verification_attempts set made_at = made_at - 16 * 60000 where user_id = ?", script.id);
    assert.match(answer(await tap(rig, script, quick, { fast: true })), /This check expired\. Press Verify again\./);
  } finally { rig.close(); }
});

test("26-31: staff cards approve and deny, a non-staff press is refused, Deny all turns away the waiting, lookup removes verification, and a person who left is let in with one tap when they come back", { skip, timeout: 180_000 }, async () => {
  const rig = await start();
  try {
    const { role, panel } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS, newAccounts: 30 * DAY });
    decisions(rig, { genuine: 0.5 });
    // Cy is staff by their role (General's staff roles), as a server sets it.
    general(rig, { staffRoles: [IDS.roleA] });
    rig.roles.set(cy.id, new Set([IDS.roleA]));

    /** A 2-day-old member who presses, taps, and gives a 0.5 answer: the AI isn't sure, so a staff card. */
    async function waiting(name: string, text = "I am here for the builds") {
      const user = joinedNow(account(2, name));
      const card = await tap(rig, user, await press(rig, user));
      const run = await answerQuestion(rig, user, card, text);
      ok(run);
      return { user, review: reviewText(run, STAFF, user), run };
    }

    // 26. The person is thanked; the card has the question and answer; Sam may not Approve; the owner may.
    const one = await waiting("Wanda", "my cousin plays here, I like the builds");
    assert.match(answer(one.run), /### Thanks![\s\S]*A staff member will check and let you in soon\./);
    const cardText = textOf(one.review.message);
    assert.match(cardText, /### Wanda is waiting to get in/);
    assert.match(cardText, /They were asked “What brings you to this server\? A few words is fine\.” and answered “my cousin plays here, I like the builds”\./);
    assert.match(cardText, /the AI wasn't sure about their answer/);
    assert.match(answer(await rig.click(`verification:ok:${one.user.id}`, { messageId: one.review.id, channel: STAFF, user: bo })), /Only staff can do that\./);
    const approved = await rig.click(`verification:ok:${one.user.id}`, { messageId: one.review.id, channel: STAFF, user: ada });
    ok(approved);
    assert.ok(hasRole(rig, one.user, role!));
    assert.equal(member(rig, one.user)!.status, "verified");
    assert.equal(member(rig, one.user)!.via, "staff");
    const green = edits(approved).find(edit => edit.messageId === one.review.id);
    assert.ok(green);
    assert.match(textOf(green!.message), /✅ <@300000000000000001> let them in <t:\d+:R>\./);
    assert.deepEqual(components(green!.message), [], "the card's buttons are gone");
    const ping = sends(approved, panel.panel_channel).find(action => /staff let you in\. Welcome!/.test(textOf(action.message)));
    assert.ok(ping, "a ping in #verify");
    assert.ok(verifiedEvents(approved).some(event => event.user.id === one.user.id && event.via === "staff"));
    const unping = timerDue(rig, "verification", "unping", ping!.id);
    assert.ok(unping && unping > Date.now());
    assert.deepEqual(calls(await fire(rig, "verification", "unping", ping!.id), "delete").map(call => call.args[1]), [ping!.id]);

    // 28. Two staff press Approve on one card: the second is told it's done.
    const twice = await waiting("Tess");
    ok(await rig.click(`verification:ok:${twice.user.id}`, { messageId: twice.review.id, channel: STAFF, user: ada }));
    assert.match(answer(await rig.click(`verification:ok:${twice.user.id}`, { messageId: twice.review.id, channel: STAFF, user: cy })), /already let them in\./);

    // 27. Deny with a reason, and the person is told it on their next press.
    const denied = await waiting("Dana");
    const said = await rig.click(`verification:no:${denied.user.id}`, { messageId: denied.review.id, channel: STAFF, user: ada, modal: "verification-deny", fields: { reason: "Please read the rules first" } });
    ok(said);
    const red = edits(said).find(edit => edit.messageId === denied.review.id);
    assert.ok(red);
    assert.match(textOf(red!.message), /🛑 <@300000000000000001> said no <t:\d+:R>\. They were told “Please read the rules first”\./);
    assert.match(answer(await press(rig, denied.user)), /Staff couldn't let you in\. They said “Please read the rules first”\./);

    // 29. They leave before Approve: Approve refuses (security ruling 27), and they're still waiting for staff.
    const left = await waiting("Lee");
    JOINED.set(left.user.id, null);
    ok(await rig.member("leave", { user: left.user }));
    const away = await rig.click(`verification:ok:${left.user.id}`, { messageId: left.review.id, channel: STAFF, user: ada });
    assert.equal(answer(away), "They aren't in the server.");
    assert.deepEqual(away.calls.filter(call => call.method === "addRole" || call.method === "send"), []);
    assert.equal(rig.query<{ status: string }>("select status from verification_members where guild_id = ? and user_id = ?", IDS.guildA, left.user.id)[0]?.status, "pending");
    // Deny still records a decision for someone who left.
    ok(await rig.click(`verification:no:${left.user.id}`, { messageId: left.review.id, channel: STAFF, user: ada, modal: "verification-deny", fields: { reason: "Press Verify again when you're back." } }));
    assert.equal(rig.query<{ status: string }>("select status from verification_members where guild_id = ? and user_id = ?", IDS.guildA, left.user.id)[0]?.status, "denied");
    joinedNow(left.user);

    // 30. Fourteen waiting: Deny all 14 asks first, turns them all away, updates their cards, and pings nobody.
    const first = await waiting("Pat");
    const now = Date.now();
    for (let i = 0; i < 13; i++) {
      rig.exec("insert into verification_members (guild_id, user_id, status, at, account_at, name, reason, signals) values (?, ?, 'pending', ?, ?, ?, ?, '[]')",
        IDS.guildA, String(400000000000000100n + BigInt(i)), now - (i + 1) * MINUTE, now - 2 * DAY, `Wait${i}`, "the AI wasn't sure about their answer");
    }
    const list = await rig.command("verify pending");
    assert.match(answer(list), /### Waiting for staff \(14\)/);
    assert.equal(privateAnswer(list), true);
    const all = await rig.click("verification:pend:all", { messageId: replyId(list), user: ada });
    assert.match(answer(all), /Deny all 14\? They'll be told “Staff turned away everyone who was waiting\.”/);
    const yesId = String(components(lastMessage(all)).find(found => String(found.customId).startsWith("verification:pend:yes:"))?.customId);
    assert.match(yesId, /^verification:pend:yes:\d+$/);
    const yes = await rig.click(yesId, { messageId: shown(rig, all), user: ada });
    assert.match(answer(yes), /Turned away 14\./);
    assert.equal(sends(yes).length, 0, "no pings for Deny all");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from verification_members where guild_id = ? and status = 'pending'", IDS.guildA)[0]!.n, 0);
    const cardUpdates = (await drain(rig)).flatMap(run => edits(run));
    const changed = cardUpdates.find(edit => edit.messageId === first.review.id);
    assert.ok(changed, "the card is updated");
    assert.match(textOf(changed!.message), /🛑 <@300000000000000001> said no <t:\d+:R>\. They were told “Staff turned away everyone who was waiting\.”/);
    assert.deepEqual(components(changed!.message), []);

    // 31. lookup: Remove verification takes their roles; a non-staff press of that button is refused; the next press is the full check.
    const lookup = await rig.command("verify lookup", { member: one.user.id });
    assert.match(answer(lookup), /Let in by <@300000000000000001>\./);
    assert.match(answer(await rig.click(`verification:rec:r:${one.user.id}`, { messageId: replyId(lookup), user: bo })), /Only staff can do that\./);
    assert.match(answer(await rig.click(`verification:rec:r:${one.user.id}`, { messageId: replyId(lookup), user: ada })), /roles are taken\. They verify again from the start\./);
    assert.equal(member(rig, one.user)!.status, "removed");
    assert.ok(!hasRole(rig, one.user, role!));
    assert.match(answer(await press(rig, one.user)), /### Quick check/);
    assert.equal(member(rig, one.user)!.status, "removed", "the full check again, until they pass");
  } finally { rig.close(); }
});

test("17-18, 49: a bad answer misses (twice sends them to staff), a link is a miss without asking ctx.decide, and a name that pretends to be staff waits for staff", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS, newAccounts: 30 * DAY });
    const { asked } = decisions(rig, { genuine: 0.05 });

    // 17. "asdfgh": that doesn't seem to answer; a second miss goes to staff.
    const vague = joinedNow(account(2, "Vague"));
    const first = await answerQuestion(rig, vague, await tap(rig, vague, await press(rig, vague)), "asdfgh");
    assert.match(answer(first), /That doesn't seem to answer the question\. Try again in your own words\./);
    assert.ok(!hasRole(rig, vague, role!));
    const second = await answerQuestion(rig, vague, first, "qwerty");
    assert.match(answer(second), /### Thanks![\s\S]*A staff member will check/);
    assert.equal(member(rig, vague)!.status, "pending");
    assert.ok(reviewText(second, STAFF, vague));

    // 18. A link is a miss and ctx.decide isn't called.
    const spammer = joinedNow(account(2, "Spammer"));
    const before = asked.length;
    const link = await answerQuestion(rig, spammer, await tap(rig, spammer, await press(rig, spammer)), "join discord.gg/abc");
    assert.match(answer(link), /That doesn't seem to answer the question\./);
    assert.equal(asked.length, before);

    // 49. Check names: "Discord Support" with a 0.9 name goes to staff after the emoji.
    rig.decide = async request => {
      const item = "items" in request ? request.items[0]! : request;
      const state = item.state && typeof item.state === "object" && "name" in item.state ? String((item.state as { name: unknown }).name) : "";
      return { answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "name" && /support/i.test(state) ? 0.9 : 0.01 }])) } as never;
    };
    const impostor = joinedNow({ ...account(3 * 365, "Discord Support") });
    const named = await tap(rig, impostor, await press(rig, impostor));
    assert.match(answer(named), /### Thanks![\s\S]*A staff member will check/);
    assert.match(textOf(reviewText(named, STAFF, impostor).message), /their name looks like it pretends to be staff/);
  } finally { rig.close(); }
});

test("6-7: with CHANNELS Make #verify makes the channel with its permissions, Hide them hides the picked channels and leaves the private ones, and Undo puts every overwrite back", { skip, timeout: 120_000 }, async () => {
  const rig = await start({ config: CHANNELS_ON });
  try {
    FIXTURE.set(VERIFY, { name: "general", overwrites: [{ role: IDS.guildA, allow: ["history"], deny: ["send"] }] });
    FIXTURE.set(LOGS, { name: "staff", overwrites: [{ role: IDS.guildA, allow: [], deny: ["view"] }] });
    const asked = await rig.command("verify setup", {}, { channel: VERIFY });
    assert.match(answer(asked), /Make #verify/);
    assert.match(answer(asked), /Use this channel/);
    const done = await rig.click(`verification:setup:make:${IDS.ada}`, { messageId: replyId(asked), channel: VERIFY });
    ok(done);

    // 6. #verify makes the channel and sets it up: @everyone sees it, reads and writes in threads; not post, react or make threads.
    const made = calls(done, "createChannel")[0]!;
    assert.equal((made.args[0] as { name: string }).name, "verify");
    assert.equal((made.args[0] as { topic: string }).topic, "Press Verify to get in.");
    const verifyChannel = server(rig)!.verify_channel;
    assert.equal(server(rig)!.made_channel, 1);
    assert.ok(sends(done, verifyChannel).some(action => /Welcome to Test server/.test(textOf(action.message))), "the panel is posted there");
    assert.match(answer(done), /✅ \*\*1\. The button\.\*\* <@&\d+>, and the Verify button in <#\d+>\./);
    const permissions = calls(done, "setPermissions").map(call => call.args as [string, { role: string }, { allow: string[]; deny: string[] } | null, unknown]);
    const everyone = permissions.find(([channel, target]) => channel === verifyChannel && target.role === IDS.guildA)!;
    assert.deepEqual([everyone[2]!.allow.sort(), everyone[2]!.deny.sort()], [["history", "threads", "view"], ["createThreads", "react", "send"]]);
    assert.deepEqual(permissions.find(([channel, target]) => channel === verifyChannel && target.role === verifiedRole(rig))![2], { allow: [], deny: ["view"] });
    assert.equal(rig.query("select * from verification_locks where channel_id = ?", verifyChannel).length, 2);

    // 7. Hide #general and #staff: #general is hidden, #staff (private already) is untouched, and Undo restores #general exactly.
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: shown(rig, done), channel: VERIFY });
    ok(how);
    assert.match(answer(how), /<#\d+> is ready\. One step is left that only you can do\./);
    const hide = await rig.click(`verification:setup:hide:${IDS.ada}`, { messageId: shown(rig, how), channel: VERIFY });
    assert.match(answer(hide), /### Hide channels until people verify/);
    const pick = await rig.click(`verification:setup:pickhide:${IDS.ada}`, { messageId: shown(rig, hide), channel: VERIFY, values: [VERIFY, LOGS] });
    assert.match(answer(pick), /These 1 will be hidden from people who haven't verified: <#\d+>/);
    assert.match(answer(pick), /These are private already and stay as they are: <#\d+>/);
    assert.match(answer(pick), /Channels inside a category that don't follow its permissions need picking too\./);
    const hidden = await rig.click(`verification:setup:hideyes:${IDS.ada}`, { messageId: shown(rig, pick), channel: VERIFY });
    assert.match(answer(hidden), /Hiding 1 channel\. It takes about a minute\./);
    await drain(rig);
    const changedCalls = rig.runs.flatMap(run => calls(run, "setPermissions")).map(call => call.args as [string, { role: string }, { allow: string[]; deny: string[] } | null, unknown]);
    const generalEveryone = changedCalls.find(([channel, target]) => channel === VERIFY && target.role === IDS.guildA)!;
    assert.deepEqual([generalEveryone[2]!.allow.sort(), generalEveryone[2]!.deny.sort()], [["history"], ["send", "view"]]);
    assert.deepEqual(changedCalls.find(([channel, target]) => channel === VERIFY && target.role === verifiedRole(rig))![2], { allow: ["view"], deny: [] });
    assert.ok(!changedCalls.some(([channel]) => channel === LOGS), "#staff was untouched");
    assert.equal(server(rig)!.hidden, 1);
    assert.equal(rig.query("select * from verification_locks where channel_id = ?", VERIFY).length, 2);

    // Undo: every change goes back, and #general's @everyone overwrite is exactly what it was.
    const undo = await rig.click(`verification:setup:undo:${IDS.ada}`, { messageId: shown(rig, hidden), channel: VERIFY });
    assert.match(answer(undo), /Putting back \d+ changes?\. It takes about a minute\./);
    await drain(rig);
    const restored = rig.runs.flatMap(run => calls(run, "setPermissions")).map(call => call.args as [string, { role: string }, { allow: string[]; deny: string[] } | null, unknown]);
    const undoGeneral = [...restored].reverse().find(([channel, target, permissions]) => channel === VERIFY && target.role === IDS.guildA && permissions?.allow.length === 1)!;
    assert.deepEqual([undoGeneral[2]!.allow.sort(), undoGeneral[2]!.deny.sort()], [["history"], ["send"]]);
    assert.ok(restored.some(([channel, target, permissions]) => channel === VERIFY && target.role === verifiedRole(rig) && permissions === null));
    assert.equal(rig.query("select * from verification_locks").length, 0);
    assert.equal(server(rig)!.hidden, 0);
  } finally { rig.close(); }
});

test("6a: with CHANNELS, Use this channel sets #verify's permissions on the channel setup ran in, and keeps what was there for Undo", { skip, timeout: 60_000 }, async () => {
  const rig = await start({ config: CHANNELS_ON });
  try {
    FIXTURE.set(VERIFY, { name: "general", overwrites: [{ role: IDS.guildA, allow: ["history"], deny: ["send"] }] });
    const { done } = await setUp(rig, { step: "use" });
    assert.equal(rig.query("select * from verification_locks where channel_id = ?", VERIFY).length, 2);
    assert.deepEqual(JSON.parse(rig.query<{ before: string }>("select before from verification_locks where channel_id = ? and target = ?", VERIFY, IDS.guildA)[0]!.before), { allow: ["history"], deny: ["send"] });
    const permissions = calls(done, "setPermissions").map(call => call.args as [string, { role: string }, { allow: string[]; deny: string[] } | null, unknown]);
    const everyone = permissions.find(([, target]) => target.role === IDS.guildA)!;
    assert.deepEqual([everyone[2]!.allow.sort(), everyone[2]!.deny.sort()], [["history", "threads", "view"], ["createThreads", "react", "send"]]);
    assert.equal(calls(done, "createChannel").length, 0);
    assert.match(answer(done), /Posted the Verify button here\./);
    assert.equal(server(rig)!.panel_channel, VERIFY);
  } finally { rig.close(); }
});

test("8: without the Server Members intent setup says so and Give everyone isn't offered, and verification still works because people press Verify", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    noIntent = true;
    const { asked, done, role } = await setUp(rig);
    assert.match(answer(asked), /The bot can't see people join on this app right now\. Verification works anyway, because people press Verify\./);
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: shown(rig, done), channel: VERIFY });
    ok(how);
    assert.ok(!/to everyone already here first/.test(answer(how)));
    decisions(rig);
    const user = joinedNow(account(3 * 365, "NoIntent"));
    assert.match(answer(await tap(rig, user, await press(rig, user))), /You're in! 🎉/);
    assert.ok(hasRole(rig, user, role!));
    assert.match(await settingsPage(rig), /The bot can't see people join on this app right now/);
  } finally { rig.close(); }
});

test("47-48: with KICKS a member who never verified is kicked after the wait and one who did isn't, someone who pressed and stopped is, and someone who never pressed isn't", { skip, timeout: 120_000 }, async () => {
  const rig = await start({ config: KICKS_ON });
  try {
    const { role } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS, removeAfter: DAY, unverifiedRole: IDS.roleC });
    decisions(rig);
    // 47. Joins: the Unverified role on joining; the wait, then a kick with the reason; someone who verified is left alone.
    const stayed = account(3 * 365, "Stayed");
    ok(await join(rig, stayed));
    assert.ok(hasRole(rig, stayed, IDS.roleC), "the Unverified role on joining");
    assert.ok(timerDue(rig, "verification", "remove", stayed.id));
    ok(await tap(rig, stayed, await press(rig, stayed)));
    assert.ok(hasRole(rig, stayed, role!));
    assert.ok(!hasRole(rig, stayed, IDS.roleC), "the Unverified role is taken on passing");
    const never = account(3 * 365, "Never");
    ok(await join(rig, never));
    rig.exec("update core_timers set due = ? where module = 'verification' and kind = 'remove'", Date.now() + 1_000);
    rig.alarms.set("core:timer", Date.now() + 1_000);
    ok((await rig.alarm())!);
    const kicked = (await drain(rig)).flatMap(run => calls(run, "kick")).map(call => [call.args[1], (call.args[2] as { reason: string }).reason]);
    assert.deepEqual(kicked, [[never.id, "Verification: didn't verify within a day"]]);

    // 48. Without joins: pressing and stopping sets the wait; someone who never pressed has none.
    const stopped = joinedNow(account(3 * 365, "Stopped"));
    ok(await press(rig, stopped));
    assert.ok(timerDue(rig, "verification", "remove", stopped.id));
    assert.equal(timerDue(rig, "verification", "remove", bo.id), undefined);
    rig.exec("update core_timers set due = ? where module = 'verification' and kind = 'remove' and key = ?", Date.now() + 1_000, stopped.id);
    rig.alarms.set("core:timer", Date.now() + 1_000);
    ok((await rig.alarm())!);
    assert.deepEqual((await drain(rig)).flatMap(run => calls(run, "kick")).map(call => call.args[1]), [stopped.id]);
  } finally { rig.close(); }
});

test("kickLimitWords: verification's own reading of camel's kick limit sees what core's kickBanLimit sees, with camel's numbers whatever they are", () => {
  const words = (numbers: string) => `This bot has used its kicks and bans for now.${numbers} Staff can kick them by hand, or move the bot to its own app.`;
  const refused = camelRuleMessage.camel_app_kick_ban;
  const other = refused.replace(`${CAMEL_APP_RULES.kickBanPerHour} people an hour and ${CAMEL_APP_RULES.kickBanPerDay} a day`, "7 people an hour and 31 a day");
  assert.notEqual(other, refused);
  assert.equal(kickLimitWords(new Error(refused)), words(` Bots on Camel's app can do ${CAMEL_APP_RULES.kickBanPerHour} an hour and ${CAMEL_APP_RULES.kickBanPerDay} a day.`));
  assert.equal(kickLimitWords(new Error(other)), words(" Bots on Camel's app can do 7 an hour and 31 a day."));
  const vague = "Not done: bots on Camel's app can kick or ban a few people now and then.";
  assert.equal(kickLimitWords(new Error(vague)), words(""), "numbers it can't read are left out, never made up");
  // The copy is held to core's: the same refusals are the limit, and nothing else is.
  for (const said of [refused, other, vague, camelRuleMessage.camel_app_dm_count, "Missing Permissions (50013)", `Discord refused to kick Bo. ${refused}`, refused.toLowerCase()]) {
    assert.equal(kickLimitWords(new Error(said)) === null, kickBanLimit(new Error(said)) === null, said);
  }
  assert.equal(kickLimitWords(new Error("Missing Permissions (50013)")), null);
});

test("KICKS past Camel's app's limit on kicks and bans: the member stays, the log says so and what staff can do instead, and the kick isn't tried again", { skip, timeout: 120_000 }, async () => {
  const rig = await start({ config: KICKS_ON });
  try {
    await setUp(rig);
    configure(rig, { logChannel: LOGS, removeAfter: DAY });
    decisions(rig);
    const never = account(3 * 365, "Never");
    ok(await join(rig, never));
    // camel's own refusal, as the host throws it for a bot on Camel's app (src/discord/camel-app-rules.ts).
    rig.refusals.set("kick", camelRuleMessage.camel_app_kick_ban);
    rig.exec("update core_timers set due = ? where module = 'verification' and kind = 'remove'", Date.now() + 1_000);
    rig.alarms.set("core:timer", Date.now() + 1_000);
    ok((await rig.alarm())!);
    const runs = await drain(rig);
    assert.deepEqual(runs.flatMap(run => calls(run, "kick")).map(call => call.args[1]), [never.id], "asked once");
    const { kickBanPerHour: hour, kickBanPerDay: day } = CAMEL_APP_RULES;
    assert.match(allPosts(rig, LOGS), new RegExp(`⚠️ <@${never.id}> wasn't removed from the server\\. This bot has used its kicks and bans for now\\. Bots on Camel's app can do ${hour} an hour and ${day} a day\\. Staff can kick them by hand, or move the bot to its own app\\.`));
    assert.doesNotMatch(allPosts(rig, LOGS), /was removed from the server|Try again later/, "nothing tries again");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'verification'")[0]!.n, 0, "not queued again");
    assert.deepEqual(rig.query("select what from core_failures where module = 'verification'"), [], "no failure counted");
  } finally { rig.close(); }
});

test("KICKS off: no moderation permission, no removal timer on joining or pressing, and nobody is kicked", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    assert.equal(rig.version.manifest.moderation, undefined);
    const { role } = await setUp(rig);
    decisions(rig);
    const user = account(3 * 365, "Safe");
    ok(await join(rig, user));
    assert.equal(rig.query("select * from core_timers where module = 'verification' and kind = 'remove'").length, 0);
    ok(await tap(rig, user, await press(rig, user)));
    assert.ok(hasRole(rig, user, role!));
    assert.equal(rig.query("select * from core_timers where module = 'verification' and kind = 'remove'").length, 0);
    // The sweep also removes nobody.
    ok(await rig.schedule("core:sweep"));
    assert.equal(rig.query("select * from core_timers where module = 'verification' and kind = 'remove'").length, 0);
    assert.equal(rig.runs.flatMap(run => calls(run, "kick")).length, 0);
  } finally { rig.close(); }
});

test("50: the manifest asks for roles and members and nothing else; CHANNELS adds channels with manageChannels, and KICKS moderation", { skip, timeout: 120_000 }, async () => {
  const plain = await start();
  try {
    assert.equal(plain.version.manifest.roles, true);
    assert.equal(plain.version.manifest.members, true);
    assert.equal(plain.version.manifest.channels, undefined);
    assert.equal(plain.version.manifest.manageChannels, undefined);
    assert.equal(plain.version.manifest.moderation, undefined);
    assert.equal(plain.version.manifest.messages, undefined);
  } finally { plain.close(); }
  const channels = await start({ config: CHANNELS_ON });
  try {
    assert.equal(channels.version.manifest.channels, true);
    assert.equal(channels.version.manifest.manageChannels, true);
    assert.equal(channels.version.manifest.moderation, undefined);
  } finally { channels.close(); }
  const kicks = await start({ config: KICKS_ON });
  try {
    assert.equal(kicks.version.manifest.moderation, true);
    assert.equal(kicks.version.manifest.channels, undefined);
  } finally { kicks.close(); }
});

test("23-24: a refused Verified role is told with the fix and /settings shows the problem; Discord saying slow down queues the role and the card says it's on its way", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    decisions(rig);
    // 23. Discord refuses the give: they passed, but are told staff know, and /settings shows the fix.
    rig.refuseRoles.set(role!, "Missing Permissions (50013)");
    joinedNow(bo);
    assert.match(answer(await tap(rig, bo, await press(rig, bo))), /You passed, but I couldn't give you your role\. Staff have been told\./);
    const settings = await settingsPage(rig);
    assert.match(settings, /verified-role/);
    assert.ok(settings.includes(TEXT.roleProblem(`<@&${role}>`)), settings);
    rig.refuseRoles.clear();
    rig.exec("delete from verification_members where user_id = ?", bo.id);
    assert.match(answer(await tap(rig, bo, await press(rig, bo))), /You're in! 🎉/);

    // 24. Discord says slow down: the role is queued and the card says it's on its way.
    rig.refuseRoles.set(role!, "slow down: try again in a second");
    joinedNow(cy);
    assert.match(answer(await tap(rig, cy, await press(rig, cy))), /You passed\. Your role is on its way\. It can take a minute or two when many people join at once\./);
    assert.equal(rig.query("select * from core_queue where module = 'verification' and kind = 'role'").length, 1);
    rig.refuseRoles.clear();
    rig.exec("update core_queue set not_before = 0");
    await drain(rig);
    assert.ok(hasRole(rig, cy, role!));
  } finally { rig.close(); }
});

test("33, 36: a burst of new accounts pressing Verify starts raid mode with one alert, holds the very new for staff with no card of their own, lets an older account in, and ends by itself after 30 quiet minutes", { skip, timeout: 180_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS });
    decisions(rig, { genuine: 0.95 });
    // 33. Ten accounts under 30 days pressing within 2 minutes: raid mode, one alert.
    for (let i = 0; i < 10; i++) ok(await press(rig, joinedNow(account(3, `Raid${i}`))));
    assert.ok(rig.query<{ value: string }>("select value from core_settings where module = 'core.raid'")[0]?.value.includes('"on"'), "core's raid mode is on");
    const alerts = rig.runs.flatMap(run => alertCards(run, STAFF));
    assert.equal(alerts.length, 1);
    assert.match(textOf(alerts[0]!.message), /10 new accounts started verifying in 2 minutes\./);
    assert.match(textOf(alerts[0]!.message), /Until it ends, everyone answers the question, and accounts under 7 days old wait for staff\./);
    assert.deepEqual(components(alerts[0]!.message).map(found => found.customId), ["verification:raid:end", "verification:raid:keep", "verification:raid:deny"]);

    // The 11th, 3 days old: answers the question and waits for staff, with no review card of its own during a raid.
    const eleventh = joinedNow(account(3, "Eleventh"));
    const its = await tap(rig, eleventh, await press(rig, eleventh));
    assert.match(answer(its), /Lots of new accounts are arriving, so we're asking everyone one question\./);
    const waited = await answerQuestion(rig, eleventh, its, "I came for the events");
    assert.match(answer(waited), /### Thanks![\s\S]*A staff member will check/);
    assert.equal(member(rig, eleventh)!.status, "pending");
    assert.equal(reviewCards(waited, STAFF).length, 0);
    assert.ok(!hasRole(rig, eleventh, role!));

    // An account over a year old answers the question and passes.
    const older = joinedNow(account(3 * 365, "Older"));
    const olderCard = await tap(rig, older, await press(rig, older));
    assert.match(answer(olderCard), /Lots of new accounts are arriving/);
    assert.match(answer(await answerQuestion(rig, older, olderCard, "a friend told me about this place")), /You're in! 🎉/);
    assert.ok(hasRole(rig, older, role!));

    // 36. Thirty quiet minutes: core's timer ends it, and verification says so.
    const stored = JSON.parse(rig.query<{ value: string }>("select value from core_settings where module = 'core.raid'")[0]!.value) as { on: { until: number } };
    stored.on.until = Date.now() + 500;
    rig.exec("update core_settings set value = ? where guild = ? and module = 'core.raid'", JSON.stringify(stored), IDS.guildA);
    const ended = await fire(rig, "core", "raid", IDS.guildA);
    assert.match(sentText(ended, STAFF), /Raid mode ended by itself after 30 quiet minutes\./);
    assert.ok(!(rig.query<{ value: string }>("select value from core_settings where module = 'core.raid'")[0]?.value ?? "{}").includes('"on"'));
  } finally { rig.close(); }
});

test("34: three times the line of any-age accounts pressing in 2 minutes starts raid mode too", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    await setUp(rig);
    // Raid mode at 2: six accounts of any age in 2 minutes is three times the line.
    configure(rig, { staffChannel: STAFF, raidAt: 2 });
    decisions(rig);
    for (let i = 0; i < 6; i++) ok(await press(rig, joinedNow(account(3 * 365, `Old${i}`))));
    assert.ok(rig.query<{ value: string }>("select value from core_settings where module = 'core.raid'")[0]?.value.includes('"on"'), "raid mode is on");
    const alert = rig.runs.flatMap(run => alertCards(run, STAFF))[0];
    assert.ok(alert);
    assert.match(textOf(alert!.message), /6 accounts started verifying in 2 minutes\./);
    // Stricter while it is on: the next press answers the question too.
    const asked = joinedNow(account(3 * 365, "Asked"));
    assert.match(answer(await tap(rig, asked, await press(rig, asked))), /### One more thing/);
  } finally { rig.close(); }
});

test("37: with Pause nobody new gets in, members coming back still do, and ten new accounts in the hour after staff end it don't restart it", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, raidMode: "pause" });
    decisions(rig);
    // A returning member (verified before, role gone) gets in during Pause.
    const returning = joinedNow(account(3 * 365, "Returning"));
    ok(await tap(rig, returning, await press(rig, returning)));
    assert.ok(hasRole(rig, returning, role!));
    // They left and came back (Discord took the role with them), so one tap still lets them in during Pause.
    rig.roles.set(returning.id, new Set());
    JOINED.set(returning.id, null);
    ok(await rig.member("leave", { user: returning }));
    JOINED.set(returning.id, Date.now() + 1_000);
    assert.match(answer(await rig.command("verify raid", { state: "on" })), /Raid mode is on until <t:\d+:R>\./);
    const held = joinedNow(account(3, "Held"));
    const paused = await press(rig, held);
    assert.match(answer(paused), /Verification is paused for a little while because lots of new accounts arrived at once\. Please try again <t:\d+:R>\./);
    assert.match(answer(await press(rig, returning)), /Welcome back! You're in\./);
    // Staff end it; the hour's hold means ten new accounts don't start it again.
    assert.match(answer(await rig.command("verify raid", { state: "off" })), /Raid mode is off\./);
    assert.match(answer(await press(rig, joinedNow(account(3, "After")))), /### Quick check/);
    const before = rig.runs.flatMap(run => alertCards(run, STAFF)).length;
    for (let i = 0; i < 10; i++) ok(await press(rig, joinedNow(account(3, `Hold${i}`))));
    assert.equal(rig.runs.flatMap(run => alertCards(run, STAFF)).length, before, "no new alert");
    assert.ok(!(rig.query<{ value: string }>("select value from core_settings where module = 'core.raid'")[0]?.value ?? "{}").includes('"on"'));
    assert.match(answer(await press(rig, joinedNow(account(3 * 365, "Works")))), /### Quick check/);
  } finally { rig.close(); }
});

test("38: a burst of joins starts raid mode from joins, with one alert, and each of the three modes changes what a press gets", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await setUp(rig);
    configure(rig, { staffChannel: STAFF });
    decisions(rig, { genuine: 0.95 });
    // 38. Ten joins in a minute.
    for (let i = 0; i < 10; i++) ok(await join(rig, account(3, `Joiner${i}`)));
    assert.ok(rig.query<{ value: string }>("select value from core_settings where module = 'core.raid'")[0]?.value.includes('"on"'), "raid mode is on");
    const alert = rig.runs.flatMap(run => alertCards(run, STAFF))[0]!;
    assert.match(textOf(alert.message), /10 people joined in a minute\./);

    // Stricter (the default): everyone answers the question.
    const strict = joinedNow(account(3 * 365, "Strict"));
    const strictCard = await tap(rig, strict, await press(rig, strict));
    assert.match(answer(strictCard), /Lots of new accounts are arriving/);

    // Staff mode: everyone waits for staff after the check, whatever their age.
    configure(rig, { raidMode: "staff" });
    const older = joinedNow(account(3 * 365, "StaffHeld"));
    assert.match(answer(await tap(rig, older, await press(rig, older))), /### Thanks![\s\S]*A staff member will check/);
    assert.equal(member(rig, older)!.status, "pending");
  } finally { rig.close(); }
});

test("35, 39: during a raid the log gets one summary line a minute, and a raid another module starts gets a log line and no alert", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS });
    decisions(rig);
    // 39. Moderation starts it: no alert here, one log line, and its checks are stricter.
    ok(await rig.command("probe raid"));
    assert.equal(rig.runs.flatMap(run => alertCards(run)).length, 0, "verification posted no alert");
    assert.match(allPosts(rig, LOGS), /Raid mode is on\. Moderation started it\. Verification is stricter until it ends\./);
    assert.ok(timerDue(rig, "verification", "raidlog", IDS.guildA), "the minute's log timer is set");
    for (let i = 0; i < 4; i++) ok(await press(rig, joinedNow(account(3, `Count${i}`))));
    // 35. One line for the minute, not one per press.
    const tick = await fire(rig, "verification", "raidlog", IDS.guildA);
    const summary = sends(tick, LOGS).filter(action => /In the last minute, \d+ started/.test(textOf(action.message)));
    assert.equal(summary.length, 1);
    assert.match(textOf(summary[0]!.message), /In the last minute, 4 started, 0 got in, 0 are waiting for staff and 0 missed\./);
    // Moderation ends it: the log says so.
    ok(await rig.command("probe end"));
    assert.match(allPosts(rig, LOGS), /Raid mode is off\./);
  } finally { rig.close(); }
});

test("46, fail closed: ctx.decide busy asks again and lets nobody in unjudged; over budget falls back to the free checks only where the spec allows, and holds when staff would look with no staff channel", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { newAccounts: 30 * DAY, logChannel: LOGS });
    // No staff channel at all: there is nobody to fall back on.
    const user = joinedNow(account(2, "Budget"));
    const card = await tap(rig, user, await press(rig, user));
    busy(rig);
    const busyAnswer = await answerQuestion(rig, user, card, "I like the builds and the people here");
    assert.match(answer(busyAnswer), /The check is busy right now\. Press Verify again in a minute\./);
    assert.ok(!hasRole(rig, user, role!));
    assert.equal(rig.query<{ n: number }>("select count(*) as n from verification_events where kind = 'miss' and user_id = ?", user.id)[0]!.n, 0, "busy isn't a miss");
    // The form comes back, judged this time: they pass.
    decisions(rig, { genuine: 0.95 });
    assert.match(answer(await answerQuestion(rig, user, busyAnswer, "I like the builds and the people here")), /You're in! 🎉/);
    assert.ok(hasRole(rig, user, role!));

    // Over budget with staff looking (Everyone) and no staff channel: held for staff, not let in.
    configure(rig, { review: "everyone", newAccounts: 30 * DAY });
    overBudget(rig);
    const held = joinedNow(account(2, "Held"));
    const heldCard = await tap(rig, held, await press(rig, held));
    const heldAnswer = await answerQuestion(rig, held, heldCard, "I am here for the events");
    assert.match(answer(heldAnswer), /### Thanks![\s\S]*A staff member will check/);
    assert.equal(member(rig, held)!.status, "pending");
    assert.ok(!hasRole(rig, held, role!));
    assert.ok(problem(rig, "no-staff"), "/settings says people wait with no staff channel");
    assert.match(allPosts(rig, LOGS), /The AI check was skipped because the bot's AI budget ran out\./);

    // Over budget with review Never and no staff channel: the spec's fallback is the free checks, so they pass.
    configure(rig, { review: "never", newAccounts: 30 * DAY });
    const free = joinedNow(account(2, "Free"));
    const freeCard = await tap(rig, free, await press(rig, free));
    assert.match(answer(await answerQuestion(rig, free, freeCard, "I am here for the events")), /You're in! 🎉/);
    assert.ok(hasRole(rig, free, role!));
  } finally { rig.close(); }
});

test("age and name checks: a very new account is held until it is old enough and then passes, and a name that pretends to be staff waits while a normal one is let in", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { review: "never", staffYounger: 7 * DAY, newAccounts: 30 * DAY });
    decisions(rig, { genuine: 0.95 });
    const tooNew = joinedNow(account(2, "TooNew"));
    const wait = await answerQuestion(rig, tooNew, await tap(rig, tooNew, await press(rig, tooNew)), "my cousin plays here, I like the builds");
    assert.match(answer(wait), /Your account is very new\. Please come back <t:\d+:R>, when it's 7 days old\./);
    assert.ok(!hasRole(rig, tooNew, role!));
    // Old enough: in with one tap.
    configure(rig, { newAccounts: 7 * DAY });
    const older = joinedNow(account(8, "EightDays"));
    assert.match(answer(await tap(rig, older, await press(rig, older))), /You're in! 🎉/);
    assert.ok(hasRole(rig, older, role!));

    // Names: a name that pretends to be staff waits for staff; a normal one passes.
    configure(rig, { review: "unsure", staffChannel: STAFF, newAccounts: 7 * DAY });
    rig.decide = async request => {
      const item = "items" in request ? request.items[0]! : request;
      const state = item.state && typeof item.state === "object" && "name" in item.state ? String((item.state as { name: unknown }).name) : "";
      return { answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: id === "name" && /support/i.test(state) ? 0.9 : 0.01 }])) } as never;
    };
    const impostor = joinedNow({ ...account(3 * 365, "Discord Support") });
    assert.match(answer(await tap(rig, impostor, await press(rig, impostor))), /### Thanks!/);
    const normal = joinedNow(account(3 * 365, "Normal"));
    assert.match(answer(await tap(rig, normal, await press(rig, normal))), /You're in! 🎉/);
  } finally { rig.close(); }
});

test("9: the daily safety check posts once when the server grew with nobody pressing, /settings shows it, and the next press clears it", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    const { panel } = await setUp(rig);
    configure(rig, { staffChannel: STAFF });
    // Step 2 was done two days ago; six people joined since, and nobody pressed Verify.
    const twoDaysAgo = Date.now() - 2 * DAY - 3_600_000;
    for (let i = 0; i < 6; i++) ok(await join(rig, account(30, `Grew${i}`)));
    rig.exec("update verification_servers set step2_at = ?, members_at = ?, members_seen = 3, warned_at = null where guild_id = ?", twoDaysAgo, twoDaysAgo, IDS.guildA);
    const daily = await fire(rig, "verification", "cleanup", IDS.guildA);
    assert.match(sentText(daily, STAFF), /The server grew by 6 in 2 days, but nobody pressed Verify\./);
    assert.match(await settingsPage(rig), /The server grew by 6 in 2 days, but nobody pressed Verify\./);
    // The next press clears it: someone did see #verify.
    const user = joinedNow(account(3 * 365, "Presses"));
    assert.match(answer(await press(rig, user)), /Quick check/);
    assert.equal(problem(rig, "safety"), undefined);
    assert.match(await settingsPage(rig), /This week: 0 verified, 0 waited for staff, 0 missed\./);
    assert.ok(panel.started_at);
  } finally { rig.close(); }
});

test("setup twice: Post it again keeps started_at, and Give everyone already here runs once and queues the role for everyone without it", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    // Give everyone is offered before step 2, so start from the checklist (no I've done it yet).
    const { cardId, role } = await setUp(rig);
    const started = server(rig)!.started_at;
    const panelBefore = server(rig)!.panel_message;
    const again = await rig.click(`verification:setup:post:${IDS.ada}`, { messageId: cardId, channel: VERIFY });
    ok(again);
    assert.match(answer(again), /Posted the Verify button here\./);
    assert.equal(server(rig)!.started_at, started, "re-running setup doesn't reset the gate's start");
    assert.notEqual(server(rig)!.panel_message, panelBefore, "Post it again posts the panel");

    // Give everyone: the people without the role are queued once, however often staff press it.
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: cardId, channel: VERIFY });
    assert.match(answer(how), /Give @Verified to everyone already here first/);
    const give = await rig.click(`verification:setup:give:${IDS.ada}`, { messageId: shown(rig, how), channel: VERIFY });
    assert.match(answer(give), /Given to \d+ of \d+\./);
    const queued = rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'verification' and kind = 'give'")[0]!.n;
    assert.ok(queued >= 2, `people without the role: ${queued}`);
    const twice = await rig.click(`verification:setup:give:${IDS.ada}`, { messageId: shown(rig, give), channel: VERIFY });
    assert.match(answer(twice), /Given to \d+ of \d+\./);
    assert.equal(rig.query<{ n: number }>("select count(*) as n from core_queue where module = 'verification' and kind = 'give'")[0]!.n, queued, "nothing is queued twice");
    await drain(rig);
    assert.ok(hasRole(rig, bo, role!));
    assert.ok(hasRole(rig, cy, role!));
    assert.equal(server(rig)!.give_total, queued);
  } finally { rig.close(); }
});

test("setup twice: a second I've done it keeps started_at, so someone who joined between the two runs gets the full check", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { done } = await setUp(rig);
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: shown(rig, done), channel: VERIFY });
    ok(how);
    const step2 = shown(rig, how);
    ok(await rig.click(`verification:setup:done:${IDS.ada}`, { messageId: step2, channel: VERIFY }));
    // The gate started a minute before this second run.
    rig.exec("update verification_servers set started_at = ? where guild_id = ?", Date.now() - MINUTE, IDS.guildA);
    const started = server(rig)!.started_at;
    const between = joinedNow(account(3 * 365, "Between"));
    const again = await rig.click(`verification:setup:done:${IDS.ada}`, { messageId: step2, channel: VERIFY });
    ok(again);
    assert.equal(server(rig)!.started_at, started, "the gate's start doesn't move");
    assert.ok(server(rig)!.step2_at! >= started!, "step 2 is done again");
    decisions(rig);
    assert.match(answer(await press(rig, between)), /### Quick check/, "joined after started_at, so the full check");
  } finally { rig.close(); }
});

test("a Verified role taken by hand gets the full check again, not Welcome back", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    decisions(rig);
    const user = joinedNow(account(3 * 365, "Hand"));
    assert.match(answer(await tap(rig, user, await press(rig, user))), /You're in! 🎉/);
    assert.ok(hasRole(rig, user, role!));
    // Staff (or a jail/mute module) took the role; the person didn't leave. One press must not undo that.
    rig.roles.set(user.id, new Set());
    const again = await press(rig, user);
    assert.match(answer(again), /### Quick check/);
    assert.ok(!/Welcome back/.test(answer(again)));
    assert.ok(!hasRole(rig, user, role!), "no role until the check is done");
  } finally { rig.close(); }
});

test("a request camel refuses is a miss: no role, no budget line in the log", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { logChannel: LOGS, newAccounts: 30 * DAY });
    rig.decide = async () => { throw new Error("ctx.decide's request was refused: the answer was refused by the model"); };
    const user = joinedNow(account(2, "Refused"));
    const card = await tap(rig, user, await press(rig, user));
    const answered = await answerQuestion(rig, user, card, "I came here to meet people");
    assert.match(answer(answered), /That doesn't seem to answer the question/);
    assert.ok(!hasRole(rig, user, role!));
    assert.equal(rig.query<{ n: number }>("select count(*) as n from verification_events where kind = 'miss' and user_id = ?", user.id)[0]!.n, 1);
    assert.ok(!/AI budget ran out/.test(allPosts(rig, LOGS)));
  } finally { rig.close(); }
});

test("a press when ctx.decide is down gets the busy reply, not This interaction failed", { skip, timeout: 90_000 }, async () => {
  const rig = await start();
  try {
    await setUp(rig);
    rig.decide = async () => { throw new Error("ctx.decide is not available right now: try again later, or fall back to ctx.ai"); };
    const user = joinedNow(account(3 * 365, "NoDecide"));
    const run = await press(rig, user);
    ok(run);
    assert.match(answer(run), /The check is busy right now\. Press Verify again in a minute\./);
    assert.equal(attemptOf(rig, user), undefined, "no check started");
    assert.equal(member(rig, user), undefined);
  } finally { rig.close(); }
});

test("cards already out follow raid mode when it starts: Pause gives no role, Staff sends them to staff", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  try {
    const { role } = await setUp(rig);
    configure(rig, { staffChannel: STAFF, logChannel: LOGS, raidMode: "pause" });
    decisions(rig);
    const held = joinedNow(account(3 * 365, "HeldCard"));
    const pausedCard = await press(rig, held);
    assert.match(answer(pausedCard), /### Quick check/);
    ok(await rig.command("probe raid"));
    assert.match(answer(await tap(rig, held, pausedCard)), /Verification is paused for a little while/);
    assert.ok(!hasRole(rig, held, role!));
    assert.notEqual(member(rig, held)!.status, "verified");

    ok(await rig.command("probe end"));
    configure(rig, { raidMode: "staff" });
    const waiting = joinedNow(account(3 * 365, "StaffCard"));
    const staffCard = await press(rig, waiting);
    assert.match(answer(staffCard), /### Quick check/);
    ok(await rig.command("probe raid"));
    assert.match(answer(await tap(rig, waiting, staffCard)), /### Thanks![\s\S]*A staff member will check/);
    assert.equal(member(rig, waiting)!.status, "pending");
    assert.ok(!hasRole(rig, waiting, role!));
  } finally { rig.close(); }
});

test("setup and /settings refuse a Verified role that can manage the server or ban people, and one of core's staff roles", { skip, timeout: 120_000 }, async () => {
  const rig = await start();
  const moderator = PREVIEW_ROLES.find(role => role.id === "100000000000000011")!;
  const powers = [...moderator.permissions];
  const withAdmin = () => { if (!moderator.permissions.includes("administrator")) moderator.permissions.push("administrator"); };
  try {
    const asked = await rig.command("verify setup");
    const cardId = replyId(asked);
    // The preview's Moderator can ban; add administrator for this check (the same refusal covers both).
    moderator.permissions.push("administrator");
    const refused = await rig.click(`verification:setup:role:${IDS.ada}`, { messageId: cardId, values: [moderator.id] });
    ok(refused);
    assert.match(answer(refused), /can manage the server or ban people/);
    assert.equal(verifiedRole(rig), undefined);
    assert.equal(rig.query("select * from verification_servers").length, 0, "no panel or gate stored");
    assert.equal(calls(refused, "addRole").length, 0, "the role isn't given as a test");
    moderator.permissions.splice(0, moderator.permissions.length, ...powers);

    general(rig, { staffRoles: [IDS.roleA] });
    const staff = await rig.click(`verification:setup:role:${IDS.ada}`, { messageId: cardId, values: [IDS.roleA] });
    ok(staff);
    assert.match(answer(staff), /is a staff role here/);
    assert.equal(verifiedRole(rig), undefined, "the staff role isn't saved");
    general(rig, { staffRoles: [] });

    // A safe role sets up; /settings then refuses the strong one and puts the setting back.
    ok(await rig.click(`verification:setup:role:${IDS.ada}`, { messageId: cardId, values: [IDS.roleB] }));
    assert.equal(verifiedRole(rig), IDS.roleB);
    withAdmin();
    const changed = await rig.click("core:s:set:verification:verifiedRole", { values: [moderator.id] });
    ok(changed);
    assert.match(answer(changed), /can manage the server or ban people/);
    assert.equal(verifiedRole(rig), null, "the refused change is undone");
  } finally {
    moderator.permissions.splice(0, moderator.permissions.length, ...powers);
    rig.close();
  }
});

test("CHANNELS: Undo leaves #verify viewable by @everyone, and #verify cannot be picked to hide", { skip, timeout: 120_000 }, async () => {
  const rig = await start({ config: CHANNELS_ON });
  try {
    const { done } = await setUp(rig, { step: "make" });
    const verifyChannel = server(rig)!.verify_channel;
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: shown(rig, done), channel: VERIFY });
    ok(how);
    const hide = await rig.click(`verification:setup:hide:${IDS.ada}`, { messageId: shown(rig, how), channel: VERIFY });
    ok(hide);
    const pick = await rig.click(`verification:setup:pickhide:${IDS.ada}`, { messageId: shown(rig, hide), channel: VERIFY, values: [verifyChannel] });
    ok(pick);
    assert.match(answer(pick), /These 0 will be hidden from people who haven't verified/);
    assert.deepEqual(JSON.parse(server(rig)!.plan!), [], "#verify is never in the hide plan");
    const touched = () => rig.runs.flatMap(run => calls(run, "setPermissions")).filter(call => call.args[0] === verifyChannel && (call.args[1] as { role: string }).role === IDS.guildA).length;
    const before = touched();
    const hidden = await rig.click(`verification:setup:hideyes:${IDS.ada}`, { messageId: shown(rig, pick), channel: VERIFY });
    ok(hidden);
    await drain(rig);
    assert.equal(touched(), before, "#verify's overwrite is not changed by hiding");

    const undo = await rig.click(`verification:setup:undo:${IDS.ada}`, { messageId: shown(rig, hidden), channel: VERIFY });
    ok(undo);
    await drain(rig);
    const permissions = rig.runs.flatMap(run => calls(run, "setPermissions")).map(call => call.args as [string, { role: string }, { allow: string[]; deny: string[] } | null]);
    const restored = [...permissions].reverse().find(([channel, target]) => channel === verifyChannel && target.role === IDS.guildA)!;
    assert.ok(restored, "Undo changed #verify's @everyone overwrite");
    assert.ok(restored[2]?.allow.includes("view"), "new people still see #verify");
    assert.equal(rig.query("select * from verification_locks").length, 0);
  } finally { rig.close(); }
});

test("CHANNELS: a refused Undo keeps its lock, so the change can be tried again", { skip, timeout: 90_000 }, async () => {
  const rig = await start({ config: CHANNELS_ON });
  try {
    const { done } = await setUp(rig, { step: "make" });
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: shown(rig, done), channel: VERIFY });
    ok(how);
    const locks = rig.query("select * from verification_locks").length;
    assert.ok(locks > 0, "setup kept the overwrites it changed");
    rig.refusals.set("setPermissions", "Missing Permissions (50013)");
    const failed = await rig.click(`verification:setup:undo:${IDS.ada}`, { messageId: shown(rig, how), channel: VERIFY });
    ok(failed);
    await drain(rig);
    assert.equal(rig.query("select * from verification_locks").length, locks, "a failed restore keeps its lock");
    rig.refusals.delete("setPermissions");
    const retried = await rig.click(`verification:setup:undo:${IDS.ada}`, { messageId: shown(rig, failed), channel: VERIFY });
    ok(retried);
    await drain(rig);
    assert.equal(rig.query("select * from verification_locks").length, 0);
  } finally { rig.close(); }
});

test("KICKS: at most 20 kicks in 10 minutes, and the rest wait on the module's own timer", { skip, timeout: 180_000 }, async () => {
  const rig = await start({ config: KICKS_ON });
  try {
    await setUp(rig);
    configure(rig, { removeAfter: DAY });
    for (let i = 0; i < 25; i++) ok(await join(rig, account(3 * 365, `Kick${i}`)));
    rig.exec("update core_timers set due = ? where module = 'verification' and kind = 'remove'", Date.now() + 1_000);
    rig.alarms.set("core:timer", Date.now() + 1_000);
    ok((await rig.alarm())!);
    await drain(rig);
    assert.equal(rig.runs.flatMap(run => calls(run, "kick")).length, 20, "camel's 20 in 10 minutes");
    assert.equal(rig.query<{ n: number }>("select count(*) as n from core_timers where module = 'verification' and kind = 'kick'")[0]!.n, 5, "the rest wait on their timer");
  } finally { rig.close(); }
});

test("Ruling 59: step 1's checklist failing to redraw after the role and panel are made keeps them, says so, and pressing again makes no second role or panel", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const asked = await rig.command("verify setup");
    ok(asked);
    rig.refusals.set("edit", "Unknown Message (10008)");
    const first = await rig.click(`verification:setup:here:${IDS.ada}`, { messageId: replyId(asked) });
    rig.refusals.delete("edit");
    ok(first);
    assert.deepEqual([calls(first, "createRole").length, sends(first, VERIFY).length], [1, 1]);
    assert.equal(answer(first), TEXT.setupSaved);
    const again = await rig.click(`verification:setup:here:${IDS.ada}`, { messageId: replyId(asked) });
    ok(again);
    assert.deepEqual([calls(again, "createRole").length, sends(again, VERIFY).length], [0, 0]);
    assert.match(answer(again), /The Verify button is already here\./);
  } finally { rig.close(); }
});

test("Ruling 62: I've done it while Discord is busy ticks nothing and says so; pressed again, the @everyone warning shows", { skip, timeout: 60_000 }, async () => {
  const rig = await start();
  try {
    const asked = await rig.command("verify setup");
    ok(await rig.click(`verification:setup:here:${IDS.ada}`, { messageId: replyId(asked) }));
    const how = await rig.click(`verification:setup:how:${IDS.ada}`, { messageId: replyId(asked) });
    ok(how);
    const two = shown(rig, how);
    rig.refusals.set("listRoles", "slow down: a bot can make 200 Discord actions per 10 s");
    const busy = await rig.click(`verification:setup:done:${IDS.ada}`, { messageId: two });
    rig.refusals.delete("listRoles");
    ok(busy);
    assert.deepEqual([server(rig)?.step2_at ?? null, answer(busy)], [null, TEXT.cantCheckNow]);
    const again = await rig.click(`verification:setup:done:${IDS.ada}`, { messageId: two });
    ok(again);
    assert.ok(server(rig)!.step2_at);
    assert.match(answer(again), /@everyone still has View Channels on/);
  } finally { rig.close(); }
});
