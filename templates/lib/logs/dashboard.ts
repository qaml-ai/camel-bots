// The server log's dashboard: what's logged and where each kind posts, entries stuck waiting, a test entry. The read
// stays in this server, changes nothing and asks Discord nothing (a busy server's live tab reads it every 2 seconds).
// Actions check and change settings as /settings does and post as the log does (entries.ts).
// copy.ts keeps the page's words (PAGE). The page never shows what a message said or a staff reason.
import type { Ctx, Embed, JsonSchema } from "camel-bots";
import { fitMessage, plural, userMention, type ModuleUi, type PageCaller } from "../core/index.ts";
import { LOG, PAGE, SERVER_CHANGES, agoWords } from "./copy.ts";
import { ENTRY, GROUPS, GROUP_CHANNEL, accountMadeAt, groupOn, messageLink, postWaiting, sendTest, settingsChanged, targetOf, waiting, type Group } from "./entries.ts";
import { SETTINGS, type LogsCore, type LogsSettings } from "./settings.ts";

const needs = ["manageServer"] as const;
const MINUTE = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
/** An entry posts within 5 seconds, or 30 when Discord is busy: one waiting a minute is stuck. */
const STUCK_MS = MINUTE;
/**
 * Send a test entry, once a minute per server: one press posts in every log channel (up to 5), so a held-down button
 * can't fill them. The cooldown is the server's (core.cooldown's person is this fixed key), so another manager waits
 * too. A test that posts nothing is refused, which undoes the cooldown as well: after a fix, a manager can try at once.
 */
const TEST_COOLDOWN = MINUTE, TEST_KEY = "server";
const SNOWFLAKE = /^\d{15,21}$/;
/** The switches, each one setting. */
const TOGGLES = ["logDeletes", "logEdits", "logRoles", "logServer"] as const;
/** What the page's switches send: the toggles, and joins (on keeps its choice, or new accounts' when it was off). */
const SWITCHES = [...TOGGLES, "logJoins"] as const;
type Args = Record<string, unknown>;
type Key = keyof LogsSettings;

/** A name without control, bidi or zero-width characters (C0, C1, U+061C, U+200B to U+200F, U+2060 to U+2069, U+FEFF): a sample shows the viewer's. */
const bare = (name: string) => name.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").trim();
/** A Discord id made at `at` (a sample message's). */
const idAt = (at: number) => ((BigInt(Math.floor(at)) - 1_420_070_400_000n) << 22n).toString();

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller): T {
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.refusal.reload);
  return value as T;
}

/** A message as core.post sends it (fitMessage), as plain JSON. */
const posted = (embeds: Embed[]) => JSON.parse(JSON.stringify(fitMessage({ embeds }))) as { embeds: Embed[] };

/**
 * What each group's entries look like in the log: built by the log's own code (ENTRY), with the viewer as the one who
 * acts, a plain name (PAGE.sample.member) as the one acted on, and sample words. A join is a new account's unless the
 * log takes everyone.
 */
function samples(who: PageCaller, settings: LogsSettings, now: number): Record<Group, { embeds: Embed[] }> {
  const me = { id: SNOWFLAKE.test(who.user.id) ? who.user.id : idAt(now - 400 * DAY), name: bare(who.user.name) || LOG.someone };
  const you = userMention(me.id), them = PAGE.sample.member, at = now - 5 * MINUTE, message = idAt(at), where = PAGE.sample.channel;
  return {
    messages: posted([
      ENTRY.deleted({ id: message, user: me.id, name: me.name, text: PAGE.sample.deleted, at }, where),
      ENTRY.edited(messageLink(who.guild.id, who.guild.id, message), { user: me.id, name: me.name }, PAGE.sample.before, PAGE.sample.after, where),
    ]),
    joins: posted([ENTRY.member("join", me, settings.logJoins === "all" ? accountMadeAt(me.id) : now - 2 * DAY)]),
    roles: posted([ENTRY.roles([LOG.gave(you, them, PAGE.sample.role)]), ENTRY.staff(PAGE.sample.timedOut, them, you, PAGE.sample.reason)]),
    server: posted([ENTRY.server(SERVER_CHANGES.channelCreate!, PAGE.sample.channelName, you)]),
  };
}

/**
 * Every setting the page edits and where each group posts: the part of the overview a new server's page gets too
 * (EMPTY, at the settings' defaults). A group's Post in shows only while the group is on: the Messages form with Keep
 * message text for while logs is alone (`keep_shown`), else the one without it, under moderation's line (`keep_line`).
 */
function settingsPart(settings: LogsSettings, alone: boolean) {
  const own = Object.fromEntries(GROUPS.flatMap(group => {
    const channel = settings[GROUP_CHANNEL[group]];
    return channel ? [[GROUP_CHANNEL[group], channel]] : [];
  }));
  const messages = groupOn(settings, "messages");
  // Without a log, a kind's own channel gets nothing either: the notice says so when one shows below.
  const ownShown = GROUPS.some(group => groupOn(settings, group) && settings[GROUP_CHANNEL[group]]);
  return {
    ...(settings.logChannel ? { logChannel: settings.logChannel } : { unset_line: ownShown ? PAGE.unsetOwn : PAGE.unset }),
    logDeletes: settings.logDeletes, logEdits: settings.logEdits, logRoles: settings.logRoles, logServer: settings.logServer,
    logJoins: settings.logJoins, logSkip: settings.logSkip, keepText: settings.keepText,
    keep_shown: messages && alone, ...(messages && !alone ? { keep_line: PAGE.keepModeration } : {}),
    joins_on: groupOn(settings, "joins"),
    ...Object.fromEntries(GROUPS.map(group => [`${group}_to`, settings[GROUP_CHANNEL[group]] ? "own" : "log"])), ...own,
  };
}

/** A setting's default, as core.settings gives it before anything is saved. */
const defaultOf = (setting: (typeof SETTINGS)[Key]): unknown => "default" in setting ? setting.default : setting.kind === "channels" ? [] : null;
/** Logs' settings before anything is saved. */
const DEFAULTS = Object.fromEntries(Object.entries(SETTINGS).map(([key, setting]) => [key, defaultOf(setting)])) as LogsSettings;
/**
 * A new server's page, before the log's tables exist (nothing happened there yet): every setting at its default, no
 * log channel with what to do, nothing waiting. Logs alone is assumed (both Keep message text for start at a day; with
 * moderation the method refuses only a change to logs' own). No samples: they show the viewer, unknown here.
 */
const EMPTY = { waiting: 0, ...settingsPart(DEFAULTS, true) };

/**
 * Every setting the page edits, where each group posts, what the log's channels refused (core.problems, each with its
 * channel's id), entries stuck waiting, and the samples. SQL only.
 */
async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: LogsCore) {
  const guild = who.guild.id, settings = await core.settings(guild), now = Date.now();
  const buffer = await waiting(ctx, guild);
  const lines: { waiting_line?: string } = {};
  if (settings.logChannel && buffer.count && now - buffer.oldest > STUCK_MS) lines.waiting_line = PAGE.waiting(buffer.count, agoWords(now - buffer.oldest));
  // What to fix, while entries wait or not: the channels the log posts in now (the server log, each group's that is on),
  // in PAGE.problem words by their place on this page and PAGE.steps by kind, never core's text. An invalid message
  // isn't the channel's fault (flush clears those). The channel shows by its id (format="channel": its name only to a
  // viewer who may see it).
  const problems: Array<{ text: string; steps: string; channel?: string }> = [];
  if (settings.logChannel) {
    const purposes = new Set(["log", ...GROUPS.filter(group => groupOn(settings, group)).map(group => targetOf(settings, group)!.purpose)]);
    for (const problem of await core.problems(guild)) {
      if (!purposes.has(problem.purpose) || problem.kind === "invalid") continue;
      problems.push({ text: PAGE.problem(problem.kind, problem.purpose), steps: PAGE.steps(problem.kind), ...(problem.channel ? { channel: problem.channel } : {}) });
    }
  }
  // What to press after the fix: Post them now, right under it, while entries wait; else Send a test entry.
  const fixing = problems.length ? { problems, problems_hint: lines.waiting_line ? PAGE.problemsHint.waiting : PAGE.problemsHint.test } : {};
  return {
    ...settingsPart(settings, !core.module("moderation")),
    waiting: buffer.count, ...lines, ...fixing,
    samples: samples(who, settings, now),
  };
}

/** The person may still change the server's settings: Manage Server, read fresh for this press (the gate's read). */
async function manager(who: PageCaller): Promise<void> {
  if (!(await who.can("manageServer"))) who.refuse(PAGE.refusal.reload);
}

/**
 * The page's settings: a switch (`key`, `on`), a group's row or the server log (`save`, `group`), or Stop logging
 * (`off`). Check every value before writing any, then call settingsChanged with the changed keys as /settings does.
 */
async function settingsMethod(args: Args, who: PageCaller, ctx: Ctx, core: LogsCore) {
  await manager(who);
  const guild = who.guild.id, settings = await core.settings(guild);
  const action = choice(args.action, ["switch", "save", "off"] as const, who);
  const values: Partial<Record<Key, unknown>> = {};
  let done: string;
  if (action === "switch") {
    const key = choice(args.key, SWITCHES, who);
    if (typeof args.on !== "boolean") who.refuse(PAGE.refusal.reload);
    if (key === "logJoins") {
      // On keeps the choice it had (Every join and leave stays), or takes new accounts' when it was off.
      const joins = !args.on ? "off" : settings.logJoins === "off" ? "new" : settings.logJoins;
      values.logJoins = joins;
      done = joins === "off" ? PAGE.off(PAGE.switched.logJoins!) : PAGE.joinsOn(joins, settings.logChannel !== null);
    } else {
      values[key] = args.on;
      done = args.on ? PAGE.on(PAGE.switched[key]!, settings.logChannel !== null) : PAGE.off(PAGE.switched[key]!);
    }
  } else if (action === "off") {
    if (!settings.logChannel) who.refuse(PAGE.refusal.alreadyOff);
    values.logChannel = null;
    done = PAGE.stopped;
  } else {
    const group = choice(args.group, ["log", ...GROUPS] as const, who);
    if (group === "log") {
      if (typeof args.logs_logChannel !== "string") who.refuse(PAGE.refusal.pickLog);
      values.logChannel = args.logs_logChannel;
      done = settings.logChannel ? PAGE.logMoved : PAGE.logStarted;
    } else {
      // A group's Post in (`post`, and its channel unless "The server log": a channel hidden by showIf isn't sent).
      // The joins form sends its choice (Joins of new accounts, Every join and leave) with its Post in; Off is the
      // switch's. An older tab sent the choice alone, or Off in the form.
      const joins = group === "joins" && args.logJoins !== undefined ? choice(args.logJoins, ["new", "all", "off"] as const, who) : undefined;
      const post = args.post === undefined && joins ? undefined : choice(args.post, ["log", "own"] as const, who);
      if (post) {
        const picked = args[`logs_${GROUP_CHANNEL[group]}`];
        if (post === "own" && typeof picked !== "string") who.refuse(PAGE.refusal.pickChannel);
        values[GROUP_CHANNEL[group]] = post === "own" ? picked : null;
      }
      if (joins) values.logJoins = joins;
      if (group === "messages" && args.logs_logSkip !== undefined) values.logSkip = args.logs_logSkip;
      // With moderation in the bot, its own Keep message text for is used: a change to logs' own is refused (a tab from
      // before moderation, or a new server's page, still sends it unchanged).
      if (group === "messages" && args.logs_keepText !== undefined) {
        if (core.module("moderation") && args.logs_keepText !== settings.keepText) who.refuse(PAGE.refusal.keepModeration);
        if (!core.module("moderation")) values.keepText = args.logs_keepText;
      }
      done = joins === "off" ? PAGE.savedOff
        : joins ? PAGE.joinsSaved(joins, post ? post === "own" : null, settings.logChannel !== null)
        : PAGE.saved(group, post === "own");
    }
  }
  const changed = new Map<Key, LogsSettings[Key]>();
  for (const [key, value] of Object.entries(values) as Array<[Key, unknown]>) {
    // A channel is checked to be one of this server's too (checkSettingIn); the rest by shape, as /settings checks them.
    const kind = SETTINGS[key].kind;
    const checked = kind === "channel" || kind === "channels" ? await core.checkSettingIn(guild, key, value) : core.checkSetting(key, value);
    if (!checked.ok) return who.refuse(refusalFor(key));
    if (JSON.stringify(settings[key]) !== JSON.stringify(checked.value)) changed.set(key, checked.value);
  }
  for (const [key, value] of changed) await core.setSetting(guild, key, value);
  if (changed.size) await settingsChanged(guild, [...changed.keys()], ctx, core);
  return { done: action === "save" && !changed.size ? PAGE.nothing : done };
}

/** Why a value was refused, in the page's words: a channel the bot can't find, a time out of range, else an old tab's. */
function refusalFor(key: Key): string {
  const kind = SETTINGS[key].kind;
  if (kind === "channel") return PAGE.refusal.channel;
  if (kind === "channels") return PAGE.refusal.channels;
  if (key === "keepText") return PAGE.refusal.keep(plural(SETTINGS.keepText.min / HOUR, "hour"), plural(SETTINGS.keepText.max / DAY, "day"));
  return PAGE.refusal.reload;
}

/** Post them now (`now`) or Send a test entry (`test`), as the log posts (entries.ts). Never Discord's own words. */
async function postMethod(args: Args, who: PageCaller, ctx: Ctx, core: LogsCore) {
  await manager(who);
  const guild = who.guild.id, action = choice(args.action, ["now", "test"] as const, who);
  if (!(await core.settings(guild)).logChannel) who.refuse(PAGE.refusal.noLog);
  if (action === "test") {
    // Before anything posts: within the minute, the done words say when, and nothing is sent.
    const wait = await core.cooldown(guild, TEST_KEY, "test", TEST_COOLDOWN);
    if (wait > 0) return { done: PAGE.testWait(Math.max(1, Math.ceil(wait / 1000))) };
    const result = await sendTest(core, guild, who.user.id), first = result.refused[0];
    // Nothing sent: refused, which undoes the counted refusals (a test changes nothing).
    if (!result.sent) who.refuse(first ? PAGE.why(first.problem, first.purpose) : PAGE.refusal.busy);
    if (first || result.busy) return { done: PAGE.testSome(result.sent, result.total, first ? PAGE.why(first.problem, first.purpose) : PAGE.refusal.busy) };
    return { done: PAGE.testSent(result.sent) };
  }
  if (!(await waiting(ctx, guild)).count) return { done: PAGE.nothingWaiting };
  const result = await postWaiting(ctx, core, guild), first = result.refused[0];
  if (!result.posted) {
    // Nothing posted: refused, so each channel's stop and count stay as they were.
    if (first) who.refuse(PAGE.why(first.problem, first.purpose));
    if (result.busy) who.refuse(PAGE.refusal.busy);
    if (result.dropped && !result.left) return { done: PAGE.droppedAll };
  }
  if (first) return { done: PAGE.postedSome(result.posted, result.left, PAGE.why(first.problem, first.purpose)) };
  return { done: result.left ? PAGE.postedMore(result.posted) : PAGE.posted(result.posted) };
}

// Closed schemas: every field the page reads, each left out when it doesn't apply (no nulls).
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, boolean: JsonSchema = { type: "boolean" };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const channel: JsonSchema = { type: "string", maxLength: 25 };
const embed = object({
  title: string, description: string, color: integer, footer: object({ text: string }),
  fields: { type: "array", items: object({ name: string, value: string, inline: boolean }, ["name", "value"]) },
}, []);
const message = object({ embeds: { type: "array", items: embed } });
const toEach = Object.fromEntries(GROUPS.map(group => [`${group}_to`, oneOf("log", "own")]));
const ownEach = Object.fromEntries(GROUPS.map(group => [GROUP_CHANNEL[group], channel]));
const done = object({ done: string });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: {
      needs, run: overview, empty: EMPTY,
      output: object({
        waiting: integer, logChannel: channel, unset_line: string, waiting_line: string,
        problems: { type: "array", maxItems: GROUPS.length + 1, items: object({ text: string, steps: string, channel }, ["text", "steps"]) }, problems_hint: string,
        ...Object.fromEntries(TOGGLES.map(key => [key, boolean])), logJoins: oneOf("new", "all", "off"),
        logSkip: { type: "array", items: channel }, keepText: integer, keep_shown: boolean, keep_line: string, joins_on: boolean,
        ...toEach, ...ownEach, samples: object(Object.fromEntries(GROUPS.map(group => [group, message]))),
      }, ["waiting", "logDeletes", "logEdits", "logRoles", "logServer", "logJoins", "logSkip", "keepText", "keep_shown", "joins_on", ...Object.keys(toEach)]),
    },
  },
  methods: {
    settings: {
      needs, run: settingsMethod, output: done,
      input: object({
        action: oneOf("switch", "save", "off"), key: oneOf(...SWITCHES), on: boolean,
        group: oneOf("log", ...GROUPS), post: oneOf("log", "own"), logJoins: oneOf("new", "all", "off"),
        logs_logChannel: channel, ...Object.fromEntries(GROUPS.map(group => [`logs_${GROUP_CHANNEL[group]}`, channel])),
        logs_logSkip: { type: "array", items: channel, maxItems: 25 },
        logs_keepText: { type: "integer", minimum: SETTINGS.keepText.min, maximum: SETTINGS.keepText.max },
      }, ["action"]),
    },
    post: { needs, run: postMethod, output: done, input: object({ action: oneOf("now", "test") }) },
  },
};
