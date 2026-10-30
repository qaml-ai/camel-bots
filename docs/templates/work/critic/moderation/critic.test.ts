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


// ───────────── Critic scratch tests ─────────────
const say = (label: string, value: unknown) => console.log(`## ${label}: ${typeof value === "string" ? value : JSON.stringify(value)}`);
const describeRun = (label: string, run: Run) => {
  say(`${label} deleted`, deletedIds(run).length);
  say(`${label} timeouts`, calls(run, "timeout").map(call => call.args.slice(1, 3)));
  say(`${label} notes`, notes(run));
  for (const card of cards(run)) say(`${label} card`, { content: card.content, title: card.embeds?.[0]?.title, why: field(card, "Why"), done: field(card, "Done"), strikes: field(card, "Strikes"), flagged: field(card, "Flagged") });
  if (!run.outcome.ok) say(`${label} ERROR`, run.outcome.error);
};

test("C1 day one, small server, nobody ran setup: code-check false positives members would see", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    const people = Array.from({ length: 8 }, (_, i) => newAccount(400 + i, `M${i}`));
    describeRun("steam deal", await message(rig, "free on steam this weekend, grab it: https://store.epicgames.com/en-US/free-games", { user: people[0] }));
    describeRun("reporting a scam", await message(rig, "someone DMed me 'free nitro https://dlscord-gift.com/x' is this a scam??", { user: people[1] }));
    describeRun("idiom", await message(rig, "that's the chink in their armor, push mid", { user: people[2] }));
    describeRun("car talk", await message(rig, "my tranny is slipping again on the civic", { user: people[3] }));
    describeRun("crypto chat", await message(rig, "the airdrop for eth holders is live, details https://twitter.com/ethereum", { user: people[4] }));
    for (const [i, ch] of [A, B, A].entries()) describeRun(`lol ${i + 1}`, await message(rig, "lol", { user: people[5], channel: ch }));
    describeRun("@here question", await message(rig, "is anyone @here up for ranked?", { user: people[6] }));
    say("cases", cases(rig).map(c => [c.rule_id, c.kind, c.strikes]));
    say("alerts channel made", rig.query("select value from core_settings where module = 'moderation'"));
    say("dm jobs", jobs(rig, "dm").map(job => JSON.parse(job.data).message.embeds?.[0]?.title));
  } finally { rig.close(); }
});

test("C2 raid false positive: 5 year-old members greet someone with the same mention in a minute", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const people = Array.from({ length: 5 }, (_, i) => newAccount(400 + i * 30, `Old${i}`));
    let last: Run | undefined;
    for (const person of people) last = await message(rig, `<@${IDS.ada}> happy birthday!`, { user: person, channel: A });
    describeRun("5th greeter", last!);
    say("raid rows", rig.query("select raid_id, signs, raiders, state from moderation_raids"));
    say("timeout jobs", jobs(rig, "timeout").map(job => JSON.parse(job.data)));
    say("core raid", rig.query("select value from core_settings where module = 'core.raid'"));
  } finally { rig.close(); }
});

test("C3 a merged card, then a closed-DM note: does Undo on the card still undo every case?", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const runs: Run[] = [];
    for (let i = 1; i <= 9; i++) runs.push(await message(rig, `msg ${i} about the game tonight`, { channel: i % 2 ? A : B }));
    say("cases before", cases(rig, IDS.bo).map(c => [c.case_id, c.card_id ? "card" : "-", c.status]));
    const cardId = cases(rig, IDS.bo)[0]!.card_id;
    rig.refusals.set("dm", "Discord won't deliver a DM to that user: they turned off DMs from this server's members, blocked the app, or share no server with it");
    const drained = all(await fireTimers(rig, "queue"));
    const lastEdit = edits(drained).at(-1);
    say("card edit after DM failure: title", lastEdit?.embeds?.[0]?.title);
    say("card edit after DM failure: buttons", components(lastEdit).map(found => found.customId));
    rig.refusals.delete("dm");
    // Undo with the button now on the card.
    const undoId = String(components(lastEdit).find(found => found.label === "Undo, it was fine")?.customId ?? `moderation:undo:${cases(rig, IDS.bo)[0]!.case_id}`);
    const undone = await rig.click(undoId, { messageId: cardId, user: ADA });
    ok(undone);
    say("cases after undo", cases(rig, IDS.bo).map(c => [c.case_id, c.status]));
    say("undo dm jobs", jobs(rig, "dm").map(job => JSON.parse(job.data).message));
  } finally { rig.close(); }
});

test("C4 second look clears a text in context; the same text later skips the AI for the day", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    const asked = decideWith(rig, { respect: 0.95 }, { respect: 0.3 });
    await message(rig, "you should just kill yourself lol", { user: CY });
    say("first: decide items", asked.length);
    asked.length = 0;
    decideWith(rig, { respect: 0.95 }, { respect: 0.97 }, asked);
    const later = await message(rig, "you should just kill yourself lol", { user: BO, channel: B });
    say("later: decide items (0 means skipped)", asked.length);
    say("later deleted", deletedIds(later).length);
  } finally { rig.close(); }
});

test("C5 staff Ban from a card on someone above the bot: what the member was told, and History", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    await message(rig, "you are so dumb nobody likes you", { user: CY });
    const c = cases(rig, IDS.cy)[0]!;
    rig.refusals.set("ban", "Discord won't let the bot ban that member: its app's highest role must be above the member's");
    const run = await rig.click(`moderation:ban:${IDS.cy}:${c.case_id}`, { modal: "moderation-ban", fields: { reason: "spam", delete: "86400", length: "0" }, user: ADA });
    say("reply", replyText(run));
    say("dms sent", calls(run, "dm").map(call => (call.args[1] as Sent).embeds?.[0]?.title));
    say("cases", cases(rig, IDS.cy).map(c => [c.case_id, c.kind, c.status]));
  } finally { rig.close(); }
});

test("C6 raid mode: an established member's strike: card? summary? note? DM?", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, { respect: 0.97 });
    rig.exec("insert into core_settings (guild, module, value) values (?, 'core.raid', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ on: { since: Date.now(), until: Date.now() + HOUR, by: "verification", reason: "x" } }));
  } catch (error) { say("core_raid insert failed", String(error)); }
  try {
    const run = await message(rig, "you are so dumb nobody likes you", { user: CY });
    describeRun("raid strike", run);
    say("case", cases(rig, IDS.cy));
    say("dm jobs", jobs(rig, "dm").length);
  } finally { rig.close(); }
});

test("C7 undo copy: a flood timeout undone says 'the strike is gone'", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    for (let i = 1; i <= 7; i++) await message(rig, `quick msg ${i} here`, { channel: A });
    const c = cases(rig, IDS.bo)[0]!;
    rig.exec("delete from core_queue");
    const run = await rig.click(`moderation:undo:${c.case_id}`, { messageId: c.card_id, user: ADA });
    say("undo reply", replyText(run));
    say("undo dm", jobs(rig, "dm").map(job => JSON.parse(job.data).message));
  } finally { rig.close(); }
});
