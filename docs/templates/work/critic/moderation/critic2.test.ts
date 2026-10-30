// The moderation template (templates/lib/moderation, docs/templates/moderation.md): its acceptance scenarios (§13),
// run through the real runtime as a preview runs a bot (tests/template-harness.ts). Numbers in test names are the
// spec's scenario numbers.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ae7ddddc2d917711d/src/runtime/index.ts";
import { assembleTemplate, botTs } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ae7ddddc2d917711d/src/templates/assemble.ts";
import { PREVIEW_EVERYONE, PREVIEW_ROLES, RecordingDiscordHost } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ae7ddddc2d917711d/src/app/preview.ts";
import type { BotEvent, BotHost, DecisionItem } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ae7ddddc2d917711d/src/types.ts";
import { BOT, checkBot, components, IDS, TemplateRig, textOf, type Run } from "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-ae7ddddc2d917711d/tests/template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

type Person = { id: string; name: string };
const ADA: Person = { id: IDS.ada, name: "Ada" }; // the test servers' owner
const BO: Person = { id: IDS.bo, name: "Bo" };
const CY: Person = { id: IDS.cy, name: "Cy" };
const ALERTS = IDS.spam;
const LOG = IDS.levels;
const RULES_CHANNEL = "200000000000000041";
const A = "200000000000000031", B = "200000000000000032", C = "200000000000000033";
/** The preview's test roles (src/app/preview.ts PREVIEW_ROLES): Moderator (with Discord's moderation permissions) above Member. */
const MODERATOR = "100000000000000011";
const MEMBER = "100000000000000012";
const HOUR = 3_600_000, DAY = 24 * HOUR;

// The preview host has no age-restricted channels and never remembers a timeout: these tests give it both.
const NSFW = new Set<string>();
const TIMED_OUT = new Map<string, number>();
const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
host.getChannel = async function (channel: unknown) {
  return { id: channel, guild: IDS.guildA, name: "channel", type: "text", topic: null, category: null, slowmode: 0, nsfw: NSFW.has(String(channel)), position: 0, overwrites: [] };
};
const realTimeout = host.timeout!, realMember = host.fetchMember!;
host.timeout = async function (this: unknown, ...args: unknown[]) {
  const [, user, until] = args as [string, string, number | null];
  if (until) TIMED_OUT.set(user, Date.now() + until * 1000); else TIMED_OUT.delete(user);
  return realTimeout.apply(this, args);
};
host.fetchMember = async function (this: unknown, ...args: unknown[]) {
  const member = (await realMember.apply(this, args)) as Record<string, unknown>;
  const until = TIMED_OUT.get(String(args[1]));
  return until ? { ...member, timedOutUntil: until } : member;
};
// The preview host takes whoever an event is from for the owner in memberPermissions (its first person): here only
// Ada owns the server, and the others have @everyone's permissions and their roles'.
host.memberPermissions = async function (this: { rolesOf(user: string): string[] }, ...args: unknown[]) {
  const user = String(args[1]);
  if (user === IDS.ada) return ["administrator", "manageServer", "manageMessages", "kick", "ban", "timeout"];
  const held = this.rolesOf(user);
  return [...new Set([...PREVIEW_EVERYONE, ...PREVIEW_ROLES.filter(role => held.includes(role.id)).flatMap(role => role.permissions)])];
};
test.afterEach(() => { NSFW.clear(); TIMED_OUT.clear(); });

let serial = 0;
/** A Discord id made `ago` ms ago (a message's, or an account's: its age is in its id). */
const snowflake = (ago = 0) => (((BigInt(Date.now() - ago) - 1_420_070_400_000n) << 22n) + BigInt(++serial % 4_000_000)).toString();
/** A person whose account is `days` old. */
const newAccount = (days: number, name = "Newbie"): Person => ({ id: snowflake(days * DAY), name });

/** Any event, run as the rig runs its own (the rig grows no edit, delete or audit event of its own). */
const send = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as unknown as BotEvent);

interface Msg { user?: Person; channel?: string; guild?: string; id?: string; at?: number; replyTo?: string; files?: string[]; mentionsBot?: boolean }
/** A person's message (Bo's in #general by default), with a fresh Discord id. */
function message(rig: TemplateRig, content: string, options: Msg = {}): Promise<Run> {
  const user = options.user ?? BO;
  return send(rig, {
    kind: "message", guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.general, at: options.at ?? Date.now(),
    user: { ...user, avatar: `https://cdn.discordapp.com/embed/avatars/${Number(user.id.slice(-1)) % 5}.png` },
    message: {
      id: options.id ?? snowflake(), content, mentionsBot: options.mentionsBot ?? false, ...(options.replyTo ? { replyTo: options.replyTo } : {}),
      ...(options.files ? { attachments: options.files.map((name, i) => ({ id: snowflake(), name, url: `https://cdn.example/${i}`, contentType: null, size: 10 })) } : {}),
    },
  });
}

// The host's calls, as camel's host takes them: a channel first (send, edit, delete, deleteMessage, deleteMessages).
const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const deletedIds = (run: Run) => [...calls(run, "deleteMessage").map(call => call.args[1] as string), ...calls(run, "deleteMessages").flatMap(call => call.args[1] as string[])];
/** The cards a run posted or edited in Mod alerts: the bot's own messages, as it sent them. */
type Sent = { content?: string; embeds?: Array<{ title?: string; description?: string; color?: number; fields?: Array<{ name: string; value: string }>; thumbnail?: { url: string }; footer?: { text: string } }>; components?: unknown[]; files?: unknown[] };
const cards = (run: Run) => calls(run, "send").filter(call => call.args[0] === ALERTS).map(call => call.args[1] as Sent);
const edits = (run: Run) => calls(run, "edit").map(call => call.args[2] as Sent);
const field = (sent: Sent | undefined, name: string) => sent?.embeds?.[0]?.fields?.find(found => found.name === name)?.value ?? "";
const notes = (run: Run) => calls(run, "send").filter(call => call.args[0] !== ALERTS && call.args[0] !== LOG && typeof call.args[1] === "string").map(call => call.args[1] as string);
const replyText = (run: Run) => run.actions.filter(action => action.type === "reply").map(action => textOf((action as { message: unknown }).message)).join("\n");
const cases = (rig: TemplateRig, user?: string) => rig.query<{ case_id: number; kind: string; rule_id: string; strikes: number; status: string; summed: number; card_id: string; by_id: string; timed_out_until: number }>(
  `select case_id, kind, rule_id, strikes, status, summed, card_id, by_id, timed_out_until from moderation_cases where guild_id = ?${user ? " and user_id = ?" : ""} order by case_id`, ...(user ? [IDS.guildA, user] : [IDS.guildA]));
const jobs = (rig: TemplateRig, kind?: string) => rig.query<{ kind: string; data: string }>(`select kind, data from core_queue where module = 'moderation'${kind ? " and kind = ?" : ""} order by id`, ...(kind ? [kind] : []));
const rowValue = (rig: TemplateRig, guild: string, key: string) => {
  const [row] = rig.query<{ value: string }>("select value from moderation_server where guild_id = ? and key = ?", guild, key);
  return row ? JSON.parse(row.value) : undefined;
};
const setRow = (rig: TemplateRig, guild: string, key: string, value: unknown) =>
  rig.exec("insert into moderation_server (guild_id, key, value) values (?, ?, ?) on conflict (guild_id, key) do update set value = excluded.value", guild, key, JSON.stringify(value));

/** Moderation's settings in a server, as /settings stores them (the alerts channel set, unless given). */
function setMod(rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) {
  rig.exec("insert into core_settings (guild, module, value) values (?, 'moderation', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({ alertChannel: ALERTS, ...values }));
}
const setStaff = (rig: TemplateRig, roles: string[]) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ staffRoles: roles }));

/**
 * ctx.decide answering by question id: the first pass (a text state) with `first`, the second look (a JSON state)
 * with `second` (falling back to `first`); every other question 0.01. `asked` gets each item.
 */
function decideWith(rig: TemplateRig, first: Record<string, number>, second: Record<string, number> = first, asked: DecisionItem[] = []): DecisionItem[] {
  rig.decide = (async request => {
    const answer = (item: DecisionItem) => {
      asked.push(item);
      const scores = typeof item.state === "string" ? first : { ...first, ...second };
      return { answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: scores[id] ?? 0.01 }])) };
    };
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  }) as BotHost["decide"];
  return asked;
}

/** A rig of these modules, its tables made, Mod alerts set, and the gentle start over (unless `gentle`). */
async function rigWith(ids: string[] | Record<string, string> = ["moderation"], settings: Record<string, unknown> = {}, options: { gentle?: boolean } = {}): Promise<TemplateRig> {
  const rig = await TemplateRig.start(ids, pool);
  await rig.command("help");
  setMod(rig, settings);
  if (!options.gentle) setRow(rig, IDS.guildA, "ended_gentle", Date.now());
  setRow(rig, IDS.guildA, "started", Date.now() - 10 * DAY);
  return rig;
}

/** Fire core's timer alarm until nothing more is due by `until` (a timer's own time; now by default). */
async function alarms(rig: TemplateRig, times = 8): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < times; i++) {
    const run = await rig.alarm();
    if (!run) break;
    runs.push(run);
  }
  return runs;
}
/** Make core's timers of a kind (or all) due now, then fire the alarm once, now. */
async function fireTimers(rig: TemplateRig, kind?: string): Promise<Run[]> {
  rig.exec(`update core_timers set due = ?${kind ? " where kind = ?" : ""}`, ...(kind ? [Date.now() - 1, kind] : [Date.now() - 1]));
  rig.alarms.set("core:timer", Date.now() - 1);
  return alarms(rig, 1);
}
const all = (runs: Run[]) => ({ ...runs[0]!, calls: runs.flatMap(run => run.calls), actions: runs.flatMap(run => run.actions), logs: runs.flatMap(run => run.logs) }) as Run;
const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);


const say = (label: string, value: unknown) => console.log(`## ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const inDm = (rig: TemplateRig, customId: string, options: { user?: Person; messageId?: string; modal?: string; fields?: Record<string, string> } = {}) => send(rig, {
  kind: "interaction", guild: null, channel: "200000000000000077", user: options.user ?? BO, customId, interaction: { id: snowflake(), token: "rig" },
  ...(options.messageId ? { message: { id: options.messageId } } : {}), ...(options.modal ? { modal: options.modal } : {}), ...(options.fields ? { fields: options.fields } : {}),
});
const edited = (rig: TemplateRig, id: string, content: string, channel: string = IDS.general) => send(rig, { kind: "messageEdited", guild: IDS.guildA, channel, user: BO, message: { id, content, editedAt: Date.now() } });

test("C8 logs: 10 long edits within 5 seconds, one flush", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation", "logs"]);
  try {
    decideWith(rig, {});
    rig.exec("insert into core_settings (guild, module, value) values (?, 'logs', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ logChannel: LOG }));
    const long = (n: number) => `${"a long message about the raid boss strategy and who brings what ".repeat(16)} v${n}`;
    for (let i = 0; i < 10; i++) {
      const id = snowflake();
      await message(rig, long(i), { id, user: CY });
      await edited(rig, id, `${long(i)} edited`);
    }
    const flushed = all(await fireTimers(rig, "flush"));
    say("flush ok", flushed.outcome.ok);
    const sends = calls(flushed, "send").filter(call => call.args[0] === LOG);
    say("log sends", sends.length);
    for (const s of sends) { const m = s.args[1] as Sent; say("embeds/total chars", [m.embeds?.length, JSON.stringify(m.embeds).length]); }
    say("logs lines", flushed.logs.filter(line => /refus|log|6,?000|too long/i.test(line)).slice(0, 5));
    say("core problems", rig.query("select module, purpose, failures, detail from core_problems"));
  } finally { rig.close(); }
});

test("C9 raid: a staff member's own message with the raid text is deleted", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    setStaff(rig, [IDS.roleA]);
    const mod = newAccount(500, "Mod");
    rig.roles.set(mod.id, new Set([IDS.roleA]));
    const senders = [newAccount(1, "N1"), newAccount(1, "N2"), newAccount(1, "N3"), newAccount(1, "N4")];
    for (const user of senders) await message(rig, "free stuff at discord.gg/raidz", { user, channel: A });
    const id = snowflake();
    const run = await message(rig, "free stuff at discord.gg/raidz", { user: mod, channel: A, id });
    say("staff message deleted", deletedIds(run).includes(id));
    say("deletes counted bot-wide", rowValue(rig, "", "deletes"));
    say("cases", cases(rig).map(c => [c.rule_id, c.kind, c.summed, c.card_id ? "card" : "-"]));
    say("cards in alerts", cards(run).map(c => c.embeds?.[0]?.title));
  } finally { rig.close(); }
});

test("C10 AI budget used in server A: does server B get its pause card?", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    setMod(rig, {}, IDS.guildB);
    setRow(rig, IDS.guildB, "ended_gentle", Date.now());
    rig.decide = (async () => { throw new Error("This bot has used today's AI budget ($5); it resets at midnight UTC"); }) as BotHost["decide"];
    const a = await message(rig, "this is a normal message in A");
    say("A pause card", cards(a).map(c => c.embeds?.[0]?.title));
    const b = await message(rig, "this is a normal message in B", { guild: IDS.guildB, channel: IDS.otherGeneral });
    say("B sends", calls(b, "send").map(call => [call.args[0], (call.args[1] as Sent).embeds?.[0]?.title]));
    say("B problems", rig.query("select guild, purpose from core_problems"));
  } finally { rig.close(); }
});

test("C11 appeal through tickets: is the member's form answered?", { skip, timeout: 60_000 }, async () => {
  const PROBE = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", on: { "tickets:open": () => ({ opened: { number: 12, channel: "200000000000000099" } }) } });`;
  const { files } = await assembleTemplate(["moderation"]);
  const rig = await rigWith({ ...files, "lib/probe/index.ts": PROBE, "bot.ts": botTs(["moderation", "probe"]) });
  try {
    await rig.command("mod timeout", { member: IDS.bo, duration: "1h", reason: "loud" });
    const caseId = cases(rig, IDS.bo)[0]!.case_id;
    const appeal = await inDm(rig, `moderation:appeal:${IDS.guildA}:${caseId}`, { modal: "moderation-appeal", fields: { what: "I was quiet" } });
    say("actions", appeal.actions.map(a => a.type));
    say("outcome", { ok: appeal.outcome.ok, logs: appeal.outcome.logs?.slice(-3) });
  } finally { rig.close(); }
});

test("C12 a crafted press: Bo (not staff) presses Ban the raiders / Accept an appeal / the summary's Put one back", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (const name of ["a", "b", "c"]) await message(rig, "lol", { channel: A, user: CY });
    const c = cases(rig, IDS.cy)[0]!;
    const back = await rig.click("moderation:back", { values: [String(c.case_id)], user: BO });
    say("Bo Put one back", replyText(back));
    const ban = await rig.click("moderation:raid:banyes:1", { user: BO });
    say("Bo raid ban", replyText(ban));
    const acc = await rig.click(`moderation:acc:${c.case_id}`, { modal: "moderation-answer", fields: {}, user: BO });
    say("Bo accept", replyText(acc));
    // A Member-role helper who is staff by role but has no Ban permission presses the raid card's Ban.
    setStaff(rig, [MEMBER]);
    rig.roles.set(IDS.bo, new Set([MEMBER]));
    const helper = await rig.click("moderation:raid:banyes:1", { user: BO });
    say("helper raid ban (no raid row)", replyText(helper));
  } finally { rig.close(); }
});

test("C13 day one: first hit makes #mod-alerts (no staff yet); then setup picks @Moderator as staff: can they see it?", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    const first = await message(rig, "you absolute r3tard", { user: CY });
    const made = calls(first, "createChannel");
    say("createChannel", made.map(call => call.args[0]));
    const sends = calls(first, "send");
    for (const s of sends) { const m = s.args[1] as Sent | string; say("first-hit send", typeof m === "string" ? m : { content: m.content, title: m.embeds?.[0]?.title, desc: m.embeds?.[0]?.description?.slice(0, 200), fields: m.embeds?.[0]?.fields?.map(f => `${f.name}: ${f.value}`) }); }
    const setup = await rig.command("mod setup");
    const pick = await rig.click("moderation:setup:staff", { values: [MODERATOR], messageId: rig.lastMessageId(setup), user: ADA });
    say("setup staff calls", pick.calls.map(call => call.method));
  } finally { rig.close(); }
});
