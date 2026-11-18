// The server log's dashboard: what's logged and where each kind posts, entries stuck waiting, a test entry. The read
// stays in this server, changes nothing and asks Discord nothing (a busy server's live tab reads it every 2 seconds).
// Actions check and change settings as /settings does and post as the log does (entries.ts).
// copy.ts keeps the page's words (PAGE). The page never shows what a message said or a staff reason.
import type { Ctx, Embed, JsonSchema } from "camel-bots";
import { fitMessage, userMention, type ModuleUi, type PageCaller } from "../core/index.ts";
import { LOG, PAGE, SERVER_CHANGES, agoWords } from "./copy.ts";
import { ENTRY, GROUPS, GROUP_CHANNEL, accountMadeAt, messageLink, postWaiting, sendTest, settingsChanged, targetOf, waiting, type Group } from "./entries.ts";
import { SETTINGS, type LogsCore, type LogsSettings } from "./settings.ts";

const needs = ["manageServer"] as const;
const MINUTE = 60_000, DAY = 86_400_000;
/** An entry posts within 5 seconds, or 30 when Discord is busy: one waiting a minute is stuck. */
const STUCK_MS = MINUTE;
const SNOWFLAKE = /^\d{15,21}$/;
/** The switches, each one setting. */
const TOGGLES = ["logDeletes", "logEdits", "logRoles", "logServer"] as const;
type Args = Record<string, unknown>;
type Key = keyof LogsSettings;

/** A name without control or bidi characters (a sample shows the viewer's). */
const bare = (name: string) => name.replace(/[\u0000-\u001f\u007f‎‏‪-‮⁦-⁩]/g, "").trim();
/** A Discord id made at `at` (a sample message's). */
const idAt = (at: number) => ((BigInt(Math.floor(at)) - 1_420_070_400_000n) << 22n).toString();

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller): T {
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.refusal.reload);
  return value as T;
}

/** A message as core.post sends it (fitMessage), as plain JSON. */
const posted = (embeds: Embed[]) => JSON.parse(JSON.stringify(fitMessage({ embeds }))) as { embeds: Embed[] };

/**
 * What each group's entries look like in the log: built by the log's own code (ENTRY), with the viewer as the person
 * and sample words (PAGE.sample). A join is a new account's unless the log takes everyone.
 */
function samples(who: PageCaller, settings: LogsSettings, now: number): Record<Group, { embeds: Embed[] }> {
  const me = { id: SNOWFLAKE.test(who.user.id) ? who.user.id : idAt(now - 400 * DAY), name: bare(who.user.name) || LOG.someone };
  const you = userMention(me.id), at = now - 5 * MINUTE, message = idAt(at), where = PAGE.sample.channel;
  return {
    messages: posted([
      ENTRY.deleted({ id: message, user: me.id, name: me.name, text: PAGE.sample.deleted, at }, where),
      ENTRY.edited(messageLink(who.guild.id, who.guild.id, message), { user: me.id, name: me.name }, PAGE.sample.before, PAGE.sample.after, where),
    ]),
    joins: posted([ENTRY.member("join", me, settings.logJoins === "all" ? accountMadeAt(me.id) : now - 2 * DAY)]),
    roles: posted([ENTRY.roles([LOG.gave(you, you, PAGE.sample.role)]), ENTRY.staff(PAGE.sample.timedOut, you, you, PAGE.sample.reason)]),
    server: posted([ENTRY.server(SERVER_CHANGES.channelCreate!, PAGE.sample.channelName, you)]),
  };
}

/** Every setting the page edits, where each group posts, why entries are stuck waiting, and the samples. SQL only. */
async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: LogsCore) {
  const guild = who.guild.id, settings = await core.settings(guild), now = Date.now();
  const alone = !core.module("moderation"), buffer = await waiting(ctx, guild);
  const lines: { waiting_line?: string; problem_line?: string } = {};
  if (settings.logChannel && buffer.count && now - buffer.oldest > STUCK_MS) {
    lines.waiting_line = PAGE.waiting(buffer.count, agoWords(now - buffer.oldest));
    // Why, under the waiting line: each channel the log posts in now, by its place on this page ("the channel for
    // messages"), never core's text. A problem's channel id isn't needed: a channel change clears them (settingsChanged).
    const purposes = new Set(["log", ...GROUPS.map(group => targetOf(settings, group)?.purpose)]);
    const why = (await core.problems(guild))
      .filter(problem => purposes.has(problem.purpose) && problem.kind !== "invalid")
      .map(problem => PAGE.why(problem.kind, problem.purpose)).join(" ");
    if (why) lines.problem_line = why;
  }
  const own = Object.fromEntries(GROUPS.flatMap(group => {
    const channel = settings[GROUP_CHANNEL[group]];
    return channel ? [[GROUP_CHANNEL[group], channel]] : [];
  }));
  return {
    ready: true,
    ...(settings.logChannel ? { logChannel: settings.logChannel } : { unset_line: PAGE.unset }),
    logDeletes: settings.logDeletes, logEdits: settings.logEdits, logRoles: settings.logRoles, logServer: settings.logServer,
    logJoins: settings.logJoins, logSkip: settings.logSkip, keepText: settings.keepText,
    keep_shown: alone, ...(alone ? {} : { keep_line: PAGE.keepModeration }),
    ...Object.fromEntries(GROUPS.map(group => [`${group}_to`, settings[GROUP_CHANNEL[group]] ? "own" : "log"])), ...own,
    waiting: buffer.count, ...lines,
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
    const key = choice(args.key, TOGGLES, who);
    if (typeof args.on !== "boolean") who.refuse(PAGE.refusal.reload);
    values[key] = args.on;
    done = args.on ? PAGE.on(PAGE.switched[key]!, settings.logChannel !== null) : PAGE.off(PAGE.switched[key]!);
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
      // A channel hidden by "Post in" isn't sent (showIf): the server log then.
      const ownChannel = choice(args.post, ["log", "own"] as const, who) === "own";
      const picked = args[`logs_${GROUP_CHANNEL[group]}`];
      if (ownChannel && typeof picked !== "string") who.refuse(PAGE.refusal.pickChannel);
      values[GROUP_CHANNEL[group]] = ownChannel ? picked : null;
      if (group === "joins") values.logJoins = choice(args.logJoins, ["new", "all", "off"] as const, who);
      if (group === "messages" && args.logs_logSkip !== undefined) values.logSkip = args.logs_logSkip;
      if (group === "messages" && args.logs_keepText !== undefined) {
        // With moderation in the bot, its own Keep message text for is used, and the page doesn't offer this one.
        if (core.module("moderation")) who.refuse(PAGE.refusal.keepModeration);
        values.keepText = args.logs_keepText;
      }
      done = group === "joins" && values.logJoins === "off" ? PAGE.savedOff : PAGE.saved(group, ownChannel);
    }
  }
  const changed = new Map<Key, LogsSettings[Key]>();
  for (const [key, value] of Object.entries(values) as Array<[Key, unknown]>) {
    // A channel is checked to be one of this server's too (checkSettingIn); the rest by shape, as /settings checks them.
    const kind = SETTINGS[key].kind;
    const checked = kind === "channel" || kind === "channels" ? await core.checkSettingIn(guild, key, value) : core.checkSetting(key, value);
    if (!checked.ok) return who.refuse(PAGE.refusal.value(SETTINGS[key].label));
    if (JSON.stringify(settings[key]) !== JSON.stringify(checked.value)) changed.set(key, checked.value);
  }
  for (const [key, value] of changed) await core.setSetting(guild, key, value);
  if (changed.size) await settingsChanged(guild, [...changed.keys()], ctx, core);
  return { done: action === "save" && !changed.size ? PAGE.nothing : done };
}

/** Post them now (`now`) or Send a test entry (`test`), as the log posts (entries.ts). Never Discord's own words. */
async function postMethod(args: Args, who: PageCaller, ctx: Ctx, core: LogsCore) {
  await manager(who);
  const guild = who.guild.id, action = choice(args.action, ["now", "test"] as const, who);
  if (!(await core.settings(guild)).logChannel) who.refuse(PAGE.refusal.noLog);
  if (action === "test") {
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
      needs, run: overview, empty: { ready: false, waiting: 0 },
      output: object({
        ready: boolean, waiting: integer, logChannel: channel, unset_line: string, waiting_line: string, problem_line: string,
        ...Object.fromEntries(TOGGLES.map(key => [key, boolean])), logJoins: oneOf("new", "all", "off"),
        logSkip: { type: "array", items: channel }, keepText: integer, keep_shown: boolean, keep_line: string,
        ...toEach, ...ownEach, samples: object(Object.fromEntries(GROUPS.map(group => [group, message]))),
      }, ["ready", "waiting"]),
    },
  },
  methods: {
    settings: {
      needs, run: settingsMethod, output: done,
      input: object({
        action: oneOf("switch", "save", "off"), key: oneOf(...TOGGLES), on: boolean,
        group: oneOf("log", ...GROUPS), post: oneOf("log", "own"), logJoins: oneOf("new", "all", "off"),
        logs_logChannel: channel, ...Object.fromEntries(GROUPS.map(group => [`logs_${GROUP_CHANNEL[group]}`, channel])),
        logs_logSkip: { type: "array", items: channel, maxItems: 25 },
        logs_keepText: { type: "integer", minimum: SETTINGS.keepText.min, maximum: SETTINGS.keepText.max },
      }, ["action"]),
    },
    post: { needs, run: postMethod, output: done, input: object({ action: oneOf("now", "test") }) },
  },
};
