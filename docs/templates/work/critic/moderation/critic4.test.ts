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
test("C17 Protect minors: what the channel sees, and Undo's apology", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { minors: 0.93 });
    const run = await message(rig, "my daughter is 12 and wants a discord, any tips for keeping her safe?", { channel: A, user: CY });
    say("notes in the channel", notes(run));
    const c = cases(rig, IDS.cy)[0]!;
    rig.exec("delete from core_queue");
    await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    say("undo DM", jobs(rig, "dm").map(job => JSON.parse(job.data).message));
  } finally { rig.close(); }
});
test("C18 Change the words of Be respectful: what question the AI gets now", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, {});
    const panel = await rig.command("mod rules");
    const id = rig.lastMessageId(panel);
    await rig.click("moderation:rules:words:respect", { messageId: id, modal: "moderation-rule", fields: { name: "", meaning: "No insults or put-downs aimed at a member, and no swearing at people." }, user: ADA });
    asked.length = 0;
    await message(rig, "you're going down next round lol", { user: CY });
    const q = (asked[0]?.questions as Record<string, { instructions: string; criteria: { false?: string } }>)?.respect;
    say("respect question now", q);
  } finally { rig.close(); }
});
