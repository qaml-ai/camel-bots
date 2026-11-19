// Welcome's dashboard. Reads stay in this server and change nothing; methods use setup's plain functions and
// /settings' change hook. Picker names belong to this module across every page in a composed bot.
import type { ChannelInfo, Ctx, GuildRole, JsonSchema, LayoutMessage } from "camel-bots";
import { classifyRefusal, errorText, escapeMarkdown, fillTemplate, fitText, formatNumber, localDate, zonedTime, type ModuleUi, type PageCaller } from "../core/index.ts";
import { MAX_RULES, QUICK_LEAVE_MS, REJOIN_MS, RULE_MAX, WELCOME_DM } from "./config.ts";
import { PAGE } from "./copy.ts";
import { SETTINGS, type WelcomeCore, type WelcomeSettings, type When } from "./settings.ts";
import { getJoin, getState, setState, type Join, type State } from "./store.ts";
import { cardBase, isDiscordFile, pictureUrl, singleCard, startCard } from "./cards.ts";
import { welcomeChannel } from "./batch.ts";
import { welcomeWhen } from "./join.ts";
import { howLong, nameThem } from "./log.ts";
import { shownName } from "./names.ts";
import { checkRows, redrawsStart, saveChannelNotes, saveGuideChannels, saveJoinRoles, sendTest, welcomeSettingsChanged } from "./setup.ts";
import { saveAgreeRole, saveRules, saveWhen, WHEN_LABELS } from "./rules.ts";
import { putStartCard } from "./start.ts";

type Args = Record<string, unknown>;
type GuideRow = { channel: string; note: string };
type DayRow = { id: string; day: string; joined: number; left: number };
type Counts = { joined: number; welcomed: number; left: number; waiting: number; hidden: number };
type PersonRow = { id: string; user_id: string; name: string; avatar: string; joined_at: number; status: string; tone: string; roles_line: string; can_name: boolean };
const needs = ["manageServer"] as const;
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, "");
const markup = /<@|<#|<t:|<\/|<a?:|\b\d{15,}\b|Discord refused/i;
const bare = (text: string) => cleanText(text).replace(/<[^>]*>|\b\d{15,}\b/g, "").replace(/<[@#]|<t:|<\/|<a?:/g, "").trim();
const nameOf = (name: string) => fitText(shownName(bare(name)).replace(/\\([\\*_~`|>#\[\]()-])/g, "$1").replace(/\s+/g, " "), 100) || PAGE.member;
const roleName = (roles: readonly GuildRole[], id: string) => fitText(bare(roles.find(role => role.id === id)?.name ?? "").replace(/\s+/g, " "), 100) || PAGE.role;
const avatarOf = (id: string) => `https://cdn.discordapp.com/embed/avatars/${/^\d{1,20}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
const choicesFor = (verifies: boolean) => (Object.keys(WHEN_LABELS) as When[])
  .filter(when => when !== (verifies ? "rules" : "verified")).map(value => ({ label: WHEN_LABELS[value], value }));
/** Bots on Camel's app share one Discord app, so their commands carry the bot's name; a bot's own app has none. */
export const onCamelApp = (ctx: Ctx): boolean => ctx.commandPrefix !== "";
const like = (q: string) => `%${q.replace(/[\\%_]/g, char => `\\${char}`)}%`;

function pageOf(args: Args) {
  const whole = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  const page = whole(args.page) ? Math.min(args.page as number, 1_000_000) : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 25, 25);
  return { limit, offset: (page - 1) * limit };
}

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, words: string = PAGE.refuse.reload): T {
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(words);
  return value as T;
}
function textArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string") who.refuse(PAGE.refuse.reload);
  return value;
}
function wordsArg(value: unknown, who: PageCaller, label: string, max: number): string {
  const text = textArg(value, who).trim();
  if (!text || text.length > max) who.refuse(PAGE.refuse.text(label, max));
  return text;
}
function idArg(value: unknown, who: PageCaller, words: string = PAGE.refuse.channel): string {
  if (typeof value !== "string" || !/^\d{17,20}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(words);
  return value;
}
function optionalId(value: unknown, who: PageCaller, words: string = PAGE.refuse.channel): string | null {
  // Kit 4 leaves empty single pickers out of a submitted form.
  return value === undefined || value === "" ? null : idArg(value, who, words);
}
function rolesArg(value: unknown, max: number, who: PageCaller): string[] {
  if (!Array.isArray(value) || value.length > max || new Set(value).size !== value.length) who.refuse(PAGE.refuse.roles(max));
  return value.map(id => idArg(id, who, PAGE.refuse.roles(max)));
}
function boolArg(value: unknown, who: PageCaller): boolean {
  if (typeof value !== "boolean") who.refuse(PAGE.refuse.reload);
  return value;
}
function colorOk(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= SETTINGS.accent.min && value <= SETTINGS.accent.max;
}
// The same unicode sequence syntax as kit 4. Constructing it keeps the ES2023 typecheck target usable.
const unicodeEmoji = new RegExp("^\\p{RGI_Emoji}$", "v");
function emojiOk(value: string): boolean {
  return value === "" || unicodeEmoji.exec(value)?.[0] === value || /^<a?:[A-Za-z0-9_]{2,32}:\d{15,21}>$/.exec(value)?.[0] === value;
}

/**
 * One setting, checked as /settings checks it, then saved. A refusal undoes this call's earlier writes. A channel or role
 * setting is checked to be this server's (core.checkSettingIn) even from a picker Field: a bot can have this module's
 * methods without its page, and then nothing else checks a hand-made call's ids.
 */
async function put(who: PageCaller, core: WelcomeCore, guild: string, key: string, value: unknown): Promise<void> {
  const kind = (SETTINGS as Readonly<Record<string, { kind: string }>>)[key]?.kind ?? "";
  const checked = ["channel", "channels", "role", "roles"].includes(kind) ? await core.checkSettingIn(guild, key, value) : core.checkSetting(key, value);
  if (!checked.ok) who.refuse(checked.words);
  await core.setSetting(guild, key as never, checked.value as never);
}

/**
 * A channel or role setting's new ids are this server's (core.checkSettingIn), checked before anything else about them
 * is read or written, so another server's id is refused with core's words and nothing is saved or sent.
 */
async function inServer(who: PageCaller, core: WelcomeCore, guild: string, key: string, value: unknown): Promise<void> {
  // A listing Discord refuses is the page's own "couldn't read the channels" refusal, not a fault.
  const checked = await core.checkSettingIn(guild, key, value).catch(() => who.refuse(PAGE.refuse.channelRead));
  if (!checked.ok) who.refuse(checked.words);
}

/**
 * The same check for roles, only for ids the server doesn't list (another server's, or none at all): a role this server
 * has but may not be given (a bot's, staff, above the caller) keeps the page's own explanation of why it was left out.
 * `roles` is the save's one listRoles read.
 */
async function rolesInServer(who: PageCaller, core: WelcomeCore, guild: string, roles: readonly GuildRole[], key: string, ids: readonly string[]): Promise<void> {
  const known = new Set(roles.map(role => role.id));
  known.add(guild); // @everyone is the server's too: the page's own words say why it can't be given
  const foreign = ids.filter(id => !known.has(id));
  if (foreign.length) await inServer(who, core, guild, key, key === "agreeRole" ? foreign[0] : foreign);
}

/** One fresh permission read per channel for this method, including the bot's owner. Failed reads never grant it. */
function viewer(who: PageCaller, ctx: Ctx) {
  let staff: Promise<boolean> | undefined, channels: Promise<ChannelInfo[]> | undefined;
  const permissions = new Map<string, Promise<readonly string[] | null>>(), failures = new Map<string, unknown>();
  const held = (id: string) => {
    if (!permissions.has(id)) permissions.set(id, ctx.discord.memberPermissions(who.guild.id, who.user.id, id).catch(error => { failures.set(id, error); return null; }));
    return permissions.get(id)!;
  };
  return {
    async staff() {
      staff ??= who.can("manageServer").catch(() => false);
      if (!await staff) who.refuse(PAGE.refuse.staff);
    },
    async channel(id: string, kinds: readonly string[], send: boolean) {
      channels ??= ctx.discord.listChannels(who.guild.id);
      const found = (await channels.catch(() => who.refuse(PAGE.refuse.channelRead))).find(channel => channel.id === id);
      if (!found || !kinds.includes(found.type)) who.refuse(PAGE.refuse.channel);
      const rights = await held(id);
      if (rights === null) who.refuse(PAGE.refuse.channelRead);
      if (!rights.includes("view") || send && !rights.includes("send")) who.refuse(send ? PAGE.refuse.channelSend : PAGE.refuse.channelView);
      return found;
    },
    /** Whether the caller may mention everyone in a channel: the same fresh read as channel()'s. */
    async mentions(id: string): Promise<boolean> {
      return !!(await held(id))?.includes("mentionEveryone");
    },
    /** Whether the caller can see and post in a channel (a failed read says no). */
    async posts(id: string): Promise<boolean> {
      const rights = await held(id);
      return !!rights?.includes("view") && rights.includes("send");
    },
    /** Whether the permission read failed because the channel is gone (deleted, or the bot isn't added there any more). Any other failure says no. */
    async gone(id: string): Promise<boolean> {
      if (await held(id) !== null || !failures.has(id)) return false;
      const problem = classifyRefusal(errorText(failures.get(id)));
      return problem === "gone" || problem === "not_added";
    },
  };
}

const pingsEveryone = (text: string) => /@(?:everyone|here)\b/.test(text);
/** Words that ping everyone and are not what was saved: only these need Mention Everyone. */
const newPing = (text: string, saved: string | undefined) => pingsEveryone(text) && text !== saved;
/** What the Start here card says, in the words that could ping: its text, the rules and the guide notes. */
const startWords = (text: string, rules: readonly string[], notes: readonly string[]) => [text, ...rules, ...notes];

/** Plain helper words only. A refusal always says what to do next, never Discord's or the host's error text. */
function resultWords(text: string, fallback: string): string {
  const clean = cleanText(text).trim();
  return clean && !markup.test(clean) ? clean : fallback;
}

/** Seven local calendar days, including today. Boundaries are recalculated in the server's zone across DST. */
async function daysOf(ctx: Ctx, core: WelcomeCore, guild: string, now: number): Promise<DayRow[]> {
  const zone = await core.timezone(guild);
  const [year, month, day] = localDate(now, zone).split("-").map(Number);
  const rows: DayRow[] = [];
  const midnight = (date: Date) => zonedTime({ year: date.getUTCFullYear(), month: date.getUTCMonth() + 1, day: date.getUTCDate(), hour: 0, minute: 0 }, zone);
  for (let offset = -6; offset <= 0; offset++) {
    const date = new Date(Date.UTC(year!, month! - 1, day! + offset));
    const start = midnight(date), end = midnight(new Date(Date.UTC(year!, month! - 1, day! + offset + 1)));
    const [counts] = await ctx.sql.query<{ joined: number; left: number }>(
      `select coalesce(sum(case when joined_at >= ? and joined_at < ? then 1 else 0 end), 0) as joined,
       coalesce(sum(case when left_at >= ? and left_at < ? then 1 else 0 end), 0) as left
       from welcome_joins where guild_id = ? and (joined_at >= ? or left_at >= ?)`,
      start, end, start, end, guild, start, start);
    rows.push({ id: localDate(start, zone), day: new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short" }).format(start), joined: counts?.joined ?? 0, left: counts?.left ?? 0 });
  }
  return rows;
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore) {
  const guild = who.guild.id, now = Date.now();
  const settings = await core.settings(guild), state = await getState(ctx, guild);
  const server = await ctx.discord.getServer(guild), roles = await ctx.discord.listRoles(guild);
  const base = await cardBase(ctx, guild, settings, server, state), verifies = core.has("verification");
  const [counts] = await ctx.sql.query<Counts>(
    `select count(*) as joined, coalesce(sum(welcomed_at is not null), 0) as welcomed,
     coalesce(sum(left_at is not null), 0) as left, coalesce(sum(state = 'waiting' and left_at is null), 0) as waiting,
     coalesce(sum(state = 'hidden' and left_at is null), 0) as hidden
     from welcome_joins where guild_id = ? and joined_at >= ?`, guild, now - REJOIN_MS);
  const checks: Array<{ id: string; tag: string; tone: string; text: string; channel?: string }> = checkRows(core, base, server, state, roles).map(row => {
    const unchecked = row.id === "joins" && state.joins === "";
    const tone = unchecked ? "note" : row.tone;
    return { id: row.id, tag: PAGE.tag[tone], tone: tone === "ok" ? "success" : tone === "fix" ? "warning" : "default",
      text: unchecked ? PAGE.unchecked(core.command("setup")) : bare(row.page) };
  });
  // The module's own problems from core, in core's words. Setup's rows already say a post or role problem it has kept.
  for (const problem of await core.problems(guild)) {
    if (problem.purpose === "welcome" && state.postProblem || problem.purpose === "join-roles" && state.roleProblem) continue;
    checks.push({ id: `problem:${problem.purpose}`, tag: PAGE.tag.fix, tone: "warning", text: fitText(bare(problem.text), 300), ...(problem.channel ? { channel: problem.channel } : {}) });
  }
  // One line when nothing needs a look. A joins check that hasn't run yet is not "working" either.
  // Notes fold in with the rest: only a check that needs a fix keeps the list open.
  const allOk = checks.length > 0 && checks.every(row => row.tone !== "warning");
  return {
    ...counts!, all_ok: allOk, all_ok_line: allOk ? state.joins === "" ? PAGE.unchecked(core.command("setup")) : PAGE.allOk : "", waiting_hint: counts?.waiting ? PAGE.waiting : PAGE.noneWaiting, checks, days: await daysOf(ctx, core, guild, now),
    channel: settings.channel ?? "", title: settings.title, emoji: settings.emoji, message: settings.message,
    color: settings.accent, picture: settings.picture, when: settings.when, when_choices: choicesFor(verifies),
    say_hi: settings.sayHi, check_names: settings.checkNames, roles: [...settings.autoRoles], delay: settings.roleDelay,
    bot_roles: [...settings.botRoles], agree_role: settings.agreeRole ?? "", verifies,
    start_text: settings.startText, guide: settings.guide.map(channel => ({ id: channel, channel, note: state.notes[channel]?.note ?? "" })),
    rules: state.rules.map((text, index) => ({ id: String(index + 1), text })), discord_page: settings.discordPage,
    goodbye: settings.goodbye, goodbye_channel: settings.goodbyeChannel ?? "", goodbye_message: settings.goodbyeMessage, log_channel: settings.logChannel ?? "",
    test_line: welcomeChannel(settings, server) ? PAGE.testLine : PAGE.noTestChannel,
    ...(state.roleProblem ? { roles_line: fillTemplate(PAGE.check.roleProblem, { role: roleName(roles, state.roleProblem) }) } : {}),
    ...(base.menus ? { menus_line: PAGE.menus(base.menus, core.command("menu")) } : {}),
    has_dm: WELCOME_DM, dm: WELCOME_DM && settings.dm, dm_message: settings.dmMessage,
    ...(WELCOME_DM && settings.dm && onCamelApp(ctx) ? { dm_line: PAGE.dmLine } : {}),
    start_line: !state.start ? PAGE.startMissing : state.start.ok ? PAGE.startUp : PAGE.startGone,
  };
}

function guideArg(value: unknown, who: PageCaller): GuideRow[] {
  if (!Array.isArray(value) || value.length > SETTINGS.guide.max) who.refuse(PAGE.refuse.guide);
  const rows = value.map((row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) who.refuse(PAGE.refuse.guide);
    const fields = row as Args, channel = idArg(fields.channel, who, PAGE.refuse.guide);
    const note = fields.note === undefined ? "" : textArg(fields.note, who).trim();
    if (note.length > 80) who.refuse(PAGE.refuse.note);
    return { channel, note };
  });
  if (new Set(rows.map(row => row.channel)).size !== rows.length) who.refuse(PAGE.refuse.guide);
  return rows;
}
function rulesArg(value: unknown, who: PageCaller): string[] {
  if (!Array.isArray(value) || value.length > MAX_RULES) who.refuse(PAGE.refuse.rules);
  return value.map((row: unknown) => {
    if (!row || typeof row !== "object" || Array.isArray(row)) who.refuse(PAGE.refuse.rules);
    const text = textArg((row as Args).text, who).trim().replace(/\s+/g, " ");
    if (!text || text.length > RULE_MAX) who.refuse(PAGE.refuse.rules);
    return text;
  });
}

const preview = (args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore) => previewCard(choice(args.kind, ["welcome", "goodbye"] as const, who), args, who, ctx, core);
/** The Start here card has a handler of its own: its Form's lists are required, and a preview shared with the other Forms would ask them of every card. */
const startPreview = (args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore) => previewCard("start", args, who, ctx, core);

async function previewCard(kind: "welcome" | "start" | "goodbye", args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore): Promise<{ card: LayoutMessage }> {
  const guild = who.guild.id, settings: WelcomeSettings = { ...await core.settings(guild) };
  const state: State = { ...await getState(ctx, guild) };
  const server = await ctx.discord.getServer(guild);
  // The form may be half written. Its text stays as typed; a bad picture or colour never breaks the real card.
  // Empty optional fields are omitted by the browser. Once its card form supplies values, omission clears them;
  // the initial fetch (only kind/part, before data defaults arrive) still previews the saved settings.
  const cardForm = args.part === "card" && ["title", "message", "welcome_color"].some(key => args[key] !== undefined);
  if (args.title !== undefined) settings.title = textArg(args.title, who);
  if (args.message !== undefined) settings.message = textArg(args.message, who);
  if (args.welcome_emoji !== undefined || cardForm) {
    const emoji = textArg(args.welcome_emoji ?? "", who).trim();
    settings.emoji = emojiOk(emoji) ? emoji : "";
  }
  if (args.welcome_color !== undefined) settings.accent = colorOk(args.welcome_color) ? args.welcome_color : SETTINGS.accent.default;
  if (args.picture !== undefined || cardForm) settings.picture = pictureUrl(textArg(args.picture ?? "", who)) ?? "";
  if (args.start_text !== undefined) settings.startText = textArg(args.start_text, who);
  if (args.discord_page !== undefined) settings.discordPage = choice(args.discord_page, ["none", "customize", "browse", "guide"] as const, who, PAGE.refuse.discordPage);
  if (args.goodbye_message !== undefined) settings.goodbyeMessage = textArg(args.goodbye_message, who);
  if (args.welcome_guide !== undefined) {
    const guide = guideArg(Array.isArray(args.welcome_guide) ? args.welcome_guide.filter(row => typeof row?.channel === "string" && row.channel !== "") : args.welcome_guide, who);
    settings.guide = guide.map(row => row.channel);
    state.notes = { ...state.notes };
    for (const row of guide) state.notes[row.channel] = { name: state.notes[row.channel]?.name ?? "", note: row.note };
  }
  if (args.welcome_rules !== undefined) state.rules = rulesArg(Array.isArray(args.welcome_rules) ? args.welcome_rules.filter(row => typeof row?.text === "string" && row.text.trim() !== "") : args.welcome_rules, who);
  if (kind === "goodbye") return { card: { layout: [{ type: "text", content: fillTemplate(settings.goodbyeMessage,
    { name: shownName(who.user.name), count: formatNumber(server.members), server: escapeMarkdown(server.name) }) }] } };
  const base = await cardBase(ctx, guild, settings, server, state);
  const member = kind === "welcome" ? await core.member(guild, who.user.id) : null;
  const card = kind === "start" ? startCard(base) : singleCard(base,
    { id: who.user.id, name: who.user.name, avatar: member?.avatar ?? null, hidden: false }, server.members + 1, { disabled: true }).message;
  // Invalid colours have no accent in the preview. Saving the same value gives the colour picker's refusal.
  if (args.welcome_color !== undefined && !colorOk(args.welcome_color)) {
    for (const part of card.layout) if (part.type === "container") delete part.accentColor;
  }
  return { card };
}

async function people(args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore): Promise<{ rows: PersonRow[]; total: number }> {
  const guild = who.guild.id, now = Date.now(), settings = await core.settings(guild);
  const show = choice(args.show ?? "all", ["all", "welcomed", "hidden", "waiting", "left"] as const, who);
  const q = args.q === undefined ? "" : textArg(args.q, who).trim().slice(0, 100);
  const { limit, offset } = pageOf(args), when = welcomeWhen(settings.when, core.has("verification"));
  // The filter is a bound value the query compares, never text built into it.
  const params = [guild, now - REJOIN_MS, show, show, show, show, show, like(q)];
  const [count] = await ctx.sql.query<{ total: number }>(
    `select count(*) as total from welcome_joins where guild_id = ? and joined_at >= ? and
     (? = 'all' or (? = 'welcomed' and welcomed_at is not null and state <> 'hidden' and left_at is null)
     or (? = 'hidden' and state = 'hidden' and left_at is null)
     or (? = 'waiting' and left_at is null and (state = 'waiting' or (welcomed_at is null and state in ('quiet', 'new'))))
     or (? = 'left' and left_at is not null)) and name like ? escape '\\'`, ...params);
  const joins = await ctx.sql.query<Join>(
    `select user_id, joined_at, name, avatar, state, roles, card_id, welcomed_at, left_at, named from welcome_joins where guild_id = ? and joined_at >= ? and
     (? = 'all' or (? = 'welcomed' and welcomed_at is not null and state <> 'hidden' and left_at is null)
     or (? = 'hidden' and state = 'hidden' and left_at is null)
     or (? = 'waiting' and left_at is null and (state = 'waiting' or (welcomed_at is null and state in ('quiet', 'new'))))
     or (? = 'left' and left_at is not null)) and name like ? escape '\\'
     order by joined_at desc, user_id desc limit ? offset ?`, ...params, limit, offset);
  const rows = joins.map((join): PersonRow => {
    const left = join.left_at !== null, hidden = join.state === "hidden", waits = join.welcomed_at === null;
    const status = left ? join.left_at! - join.joined_at < QUICK_LEAVE_MS ? PAGE.status.quick : PAGE.status.left
      : hidden ? PAGE.status.hidden : join.state === "waiting" || waits ? when === "rules" ? PAGE.status.rules : when === "verified" ? PAGE.status.verified : PAGE.status.waiting : PAGE.status.welcomed;
    return { id: join.user_id, user_id: join.user_id, name: nameOf(join.name), avatar: avatarOf(join.user_id), joined_at: join.joined_at,
      status, tone: left ? "muted" : hidden ? "warning" : join.state === "waiting" || waits ? "default" : "success",
      roles_line: left ? PAGE.noRoles : join.roles === "raid" ? PAGE.raidHeld : join.roles === "later" ? PAGE.delayed(howLong(settings.roleDelay)) : settings.autoRoles.length ? PAGE.given : PAGE.noRoles,
      can_name: hidden && !left && !join.named };
  });
  return { rows, total: count?.total ?? 0 };
}

/**
 * Giving a role takes Manage Roles in Discord, so a role newly picked here (for new members, the bot, or agreeing to the
 * rules) needs it too: the server's owner and Administrators pass. A role's permissions as the host lists them leave
 * some out (Manage Webhooks, Move Members and others), so comparing them alone can't stop a role holding more.
 */
async function mayGiveRoles(who: PageCaller, ctx: Ctx, guild: string): Promise<void> {
  if ((await ctx.discord.getServer(guild)).owner === who.user.id) return;
  const mine = (await ctx.discord.memberPermissions(guild, who.user.id).catch(() => null)) ?? who.refuse(PAGE.refuse.rolesRead);
  if (!mine.includes("administrator") && !mine.includes("manageRoles")) who.refuse(PAGE.refuse.manageRoles);
}

/** Refuse when a newly picked bot role is above the caller's highest role, can run the server, or holds any permission the caller lacks (the server's owner may pick any). */
async function botRolesAllowed(who: PageCaller, ctx: Ctx, core: WelcomeCore, guild: string, roles: readonly GuildRole[], added: readonly string[]): Promise<void> {
  const owner = (await ctx.discord.getServer(guild)).owner === who.user.id;
  const held = owner ? [] : (await core.member(guild, who.user.id).catch(() => who.refuse(PAGE.refuse.rolesRead)))?.roles ?? [];
  // What the caller holds themselves, server-wide: a role can't give a bot a permission they don't have.
  const mine: readonly string[] = owner ? [] : (await ctx.discord.memberPermissions(guild, who.user.id).catch(() => null)) ?? who.refuse(PAGE.refuse.rolesRead);
  const top = Math.max(0, ...roles.filter(role => held.includes(role.id)).map(role => role.position));
  for (const id of added) {
    const role = roles.find(found => found.id === id), name = roleName(roles, id);
    if (id === guild) who.refuse(PAGE.roleCut.everyone);
    if (!role) who.refuse(PAGE.roleCut.missing(name));
    if (role.managed) who.refuse(PAGE.roleCut.managed(name));
    if (owner) continue;
    if (role.position >= top) who.refuse(PAGE.roleCut.order(name));
    if (role.permissions.includes("administrator") || role.permissions.includes("manageServer")) who.refuse(PAGE.roleCut.powers(name));
    if (!mine.includes("administrator") && role.permissions.some(permission => !mine.includes(permission))) who.refuse(PAGE.roleCut.yours(name));
  }
}

/** Name every omitted pick, with the reason checkPicks gave. Never expose its Discord mentions. */
function rolesLeft(picks: readonly string[], result: { kept: readonly string[]; said: readonly string[] }, roles: readonly GuildRole[], guild: string): string[] {
  return picks.filter(id => !result.kept.includes(id)).map(id => {
    const name = roleName(roles, id), said = result.said.find(line => line.includes(`<@&${id}>`));
    if (id === guild) return PAGE.roleCut.everyone;
    if (!roles.some(role => role.id === id)) return PAGE.roleCut.missing(name);
    if (!said) return result.said.includes("You can only pick roles below your own highest role.") ? PAGE.roleCut.order(name) : PAGE.roleCut.other(name);
    return /belongs to Discord or a bot/.test(said) ? PAGE.roleCut.managed(name)
      : /server's staff roles/.test(said) ? PAGE.roleCut.staff(name) : /level reward/.test(said) ? PAGE.roleCut.reward(name)
      : /skip verifying/.test(said) ? PAGE.roleCut.verification(name) : /skip them/.test(said) ? PAGE.roleCut.agree(name)
      : /moderate or change the server/.test(said) ? PAGE.roleCut.powers(name) : PAGE.roleCut.other(name);
  });
}

async function save(args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore): Promise<{ done: string }> {
  const part = choice(args.part, ["card", "when", "sayHi", "checkNames", "roles", "agree", "goodbyeOn", "goodbye", "log", "dmOn", "dm"] as const, who);
  if ((part === "dmOn" || part === "dm") && !WELCOME_DM) who.refuse(PAGE.refuse.dmOff);
  const guild = who.guild.id, view = viewer(who, ctx);
  await view.staff();
  const before = await core.settings(guild), startBefore = (await getState(ctx, guild)).start;
  const changed: string[] = [];
  let done: string;
  if (part === "card") {
    const channel = optionalId(args.welcome_channel, who);
    await inServer(who, core, guild, "channel", channel);
    const title = wordsArg(args.title, who, PAGE.field.title, SETTINGS.title.max), message = wordsArg(args.message, who, PAGE.field.message, SETTINGS.message.max);
    const emoji = textArg(args.welcome_emoji ?? "", who).trim(), picture = textArg(args.picture ?? "", who).trim();
    if (emoji.length > SETTINGS.emoji.max || !emojiOk(emoji)) who.refuse(PAGE.refuse.emoji);
    if (!colorOk(args.welcome_color)) who.refuse(PAGE.refuse.color);
    if (picture.length > SETTINGS.picture.max) who.refuse(PAGE.refuse.pictureLength);
    if (isDiscordFile(picture)) who.refuse(PAGE.refuse.discordPicture);
    if (picture && !pictureUrl(picture)) who.refuse(PAGE.refuse.picture);
    const server = await ctx.discord.getServer(guild), target = channel ?? server.systemChannel;
    if (target) await view.channel(target, SETTINGS.channel.channelTypes, true);
    // Words that ping everyone need Mention Everyone in the welcome channel. Words already saved stay savable, until the
    // channel they go to changes: then they and the guide notes (every welcome card shows them) are new there.
    const moved = target !== welcomeChannel(before, server);
    const notes = moved ? Object.values((await getState(ctx, guild)).notes).map(entry => entry.note) : [];
    // Goodbyes with no channel of their own go to the welcome channel, so they move with it.
    const goodbye = moved && before.goodbye && !before.goodbyeChannel && pingsEveryone(before.goodbyeMessage);
    const words = pingsEveryone(title) && (moved || title !== before.title) || pingsEveryone(message) && (moved || message !== before.message);
    const notesPing = notes.some(pingsEveryone);
    // The refusal names what pings: this form's words first, then the guide notes, then the goodbye message that follows.
    if ((words || notesPing || goodbye) && !(target && await view.mentions(target))) {
      who.refuse(words ? PAGE.refuse.everyone : notesPing ? PAGE.refuse.everyoneNotes : PAGE.refuse.everyoneMoved);
    }
    await put(who, core, guild, "channel", channel);
    await put(who, core, guild, "title", title);
    await put(who, core, guild, "emoji", emoji);
    await put(who, core, guild, "message", message);
    await put(who, core, guild, "accent", args.welcome_color);
    await put(who, core, guild, "picture", picture);
    changed.push("channel", "title", "emoji", "message", "accent", "picture");
    done = PAGE.done.card;
  } else if (part === "when") {
    const when = choice(args.when, choicesFor(core.has("verification")).map(row => row.value), who, PAGE.refuse.when);
    const checked = core.checkSetting("when", when);
    if (!checked.ok) who.refuse(checked.words);
    const result = await saveWhen(ctx, core, guild, when);
    changed.push("when");
    done = resultWords(result, PAGE.done.when);
  } else if (part === "dm") {
    await put(who, core, guild, "dmMessage", wordsArg(args.dm_message, who, PAGE.field.dm, SETTINGS.dmMessage.max));
    changed.push("dmMessage");
    done = PAGE.done.dm;
  } else if (part === "sayHi" || part === "checkNames" || part === "goodbyeOn" || part === "dmOn") {
    const on = boolArg(args.on, who), key = part === "goodbyeOn" ? "goodbye" : part === "dmOn" ? "dm" : part;
    if (part === "goodbyeOn" && on && !before.goodbye) {
      // Turning goodbyes on posts the saved words in their channel from now on: the presser must be able to post there,
      // with @everyone only if they may mention everyone there, as the goodbye form asks.
      const server = await ctx.discord.getServer(guild), target = before.goodbyeChannel ?? welcomeChannel(before, server);
      if (target) await view.channel(target, SETTINGS.goodbyeChannel.channelTypes, true);
      if (pingsEveryone(before.goodbyeMessage) && !(target && await view.mentions(target))) who.refuse(PAGE.refuse.everyoneGoodbye);
    }
    await put(who, core, guild, key, on);
    changed.push(key);
    done = PAGE.done[part](on);
  } else if (part === "roles") {
    const picks = rolesArg(args.welcome_roles, SETTINGS.autoRoles.max, who), bots = rolesArg(args.welcome_bot_roles, SETTINGS.botRoles.max, who);
    const delay = args.welcome_delay, roles = await ctx.discord.listRoles(guild);
    await rolesInServer(who, core, guild, roles, "autoRoles", picks);
    await rolesInServer(who, core, guild, roles, "botRoles", bots);
    if (typeof delay !== "number" || !Number.isFinite(delay) || delay < SETTINGS.roleDelay.min || delay > SETTINGS.roleDelay.max) who.refuse(PAGE.refuse.delay);
    // A bot role newly picked is below the caller's own highest role and not an Administrator or Manage Server role (the
    // owner is exempt), or a member could give their own bot more than they hold. The gates people skip with don't apply.
    // A list that is the saved one is kept as it is, so changing only the delay never drops a role.
    const added = bots.filter(id => !before.botRoles.includes(id));
    if (added.length || picks.some(id => !before.autoRoles.includes(id))) await mayGiveRoles(who, ctx, guild);
    if (added.length) await botRolesAllowed(who, ctx, core, guild, roles, added);
    const joining = await saveJoinRoles(ctx, core, guild, who.user.id, picks, "autoRoles");
    if (JSON.stringify(bots) !== JSON.stringify(before.botRoles)) await put(who, core, guild, "botRoles", bots);
    await put(who, core, guild, "roleDelay", Math.round(delay));
    changed.push("autoRoles", "roleDelay", "botRoles");
    done = [PAGE.done.roles, ...rolesLeft(picks, joining, roles, guild)].join(" ");
  } else if (part === "agree") {
    if (core.has("verification")) who.refuse(PAGE.refuse.agree);
    const picked = optionalId(args.welcome_agree_role, who, PAGE.refuse.roles(1)), picks = picked ? [picked] : [];
    const roles = await ctx.discord.listRoles(guild);
    await rolesInServer(who, core, guild, roles, "agreeRole", picks);
    if (picked && picked !== before.agreeRole) await mayGiveRoles(who, ctx, guild);
    const result = await saveAgreeRole(ctx, core, guild, who.user.id, picks);
    changed.push("agreeRole");
    done = [result.kept.length ? PAGE.done.agree : PAGE.done.noAgree, ...rolesLeft(picks, result, roles, guild)].join(" ");
  } else if (part === "goodbye") {
    const channel = optionalId(args.welcome_goodbye_channel, who), message = wordsArg(args.goodbye_message, who, PAGE.field.goodbye, SETTINGS.goodbyeMessage.max);
    await inServer(who, core, guild, "goodbyeChannel", channel);
    const server = await ctx.discord.getServer(guild), target = channel ?? welcomeChannel(await core.settings(guild), server);
    if (target) await view.channel(target, SETTINGS.goodbyeChannel.channelTypes, true);
    // Saved words are new in a channel they didn't go to before.
    const moved = target !== (before.goodbyeChannel ?? welcomeChannel(before, server));
    if (newPing(message, moved ? undefined : before.goodbyeMessage) && !(target && await view.mentions(target))) who.refuse(PAGE.refuse.everyoneGoodbye);
    await put(who, core, guild, "goodbyeChannel", channel);
    await put(who, core, guild, "goodbyeMessage", message);
    changed.push("goodbyeChannel", "goodbyeMessage");
    done = PAGE.done.goodbye;
  } else {
    const channel = optionalId(args.welcome_log_channel, who);
    await inServer(who, core, guild, "logChannel", channel);
    if (channel) await view.channel(channel, SETTINGS.logChannel.channelTypes, true);
    await put(who, core, guild, "logChannel", channel);
    changed.push("logChannel");
    done = channel ? PAGE.done.log : PAGE.done.noLog;
  }
  const after = await core.settings(guild);
  const really = changed.filter(key => {
    const setting = key as keyof WelcomeSettings;
    return JSON.stringify(before[setting]) !== JSON.stringify(after[setting]);
  });
  const redraw = await mayRedraw(view, ctx, guild, startBefore, really);
  await welcomeSettingsChanged(guild, really, ctx, core, { redraw });
  await startEdited(who, ctx, guild, startBefore);
  return { done: redraw ? done : PAGE.done.startLater };
}

/**
 * Whether this save may redraw the posted Start here card: only when the caller can see and post in its channel. If not,
 * the settings are saved and the card shows them the next time it is redrawn or posted. A card whose channel is gone
 * (deleted, or the bot isn't added) is marked gone instead, and the save answers as usual.
 */
async function mayRedraw(view: ReturnType<typeof viewer>, ctx: Ctx, guild: string, start: State["start"], changed: readonly string[]): Promise<boolean> {
  if (!start?.ok || !redrawsStart(changed) || await view.posts(start.channel)) return true;
  // A channel that is gone (deleted, or the bot isn't added) is not a caller without rights: the card is gone with it.
  if (!await view.gone(start.channel)) return false;
  await setState(ctx, guild, { start: { ...start, ok: false, gone: true } });
  return true;
}

/**
 * The posted Start here card was redrawn with what was saved. If Discord refused the edit, refuse: the call's writes are
 * undone. A card that was deleted is not a refusal: it is the "not posted" state, and the overview says to post it again.
 */
async function startEdited(who: PageCaller, ctx: Ctx, guild: string, before: State["start"]): Promise<void> {
  const after = (await getState(ctx, guild)).start;
  if (before?.ok && !after?.ok && !after?.gone) who.refuse(PAGE.refuse.startEdit);
}

async function guide(args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore): Promise<{ done: string }> {
  const guild = who.guild.id, view = viewer(who, ctx);
  await view.staff();
  const before = await core.settings(guild), state = await getState(ctx, guild), startBefore = state.start;
  const text = wordsArg(args.start_text, who, PAGE.field.start, SETTINGS.startText.max);
  const rows = guideArg(args.welcome_guide, who), rules = rulesArg(args.welcome_rules, who);
  const page = choice(args.discord_page, ["none", "customize", "browse", "guide"] as const, who, PAGE.refuse.discordPage);
  const resolved: Record<string, { name: string }> = {};
  await inServer(who, core, guild, "guide", rows.map(row => row.channel));
  for (const row of rows) resolved[row.channel] = await view.channel(row.channel, ["text", "announcement", "forum", "voice"], false);
  // Words that ping everyone, newly typed, need Mention Everyone where the posted card is redrawn. Where the caller can't
  // post, the card isn't redrawn, so nothing pings.
  if (startBefore?.ok && await view.posts(startBefore.channel)) {
    const typed = startWords(text, rules, rows.map(row => row.note)), saved = startWords(before.startText, state.rules, rows.map(row => state.notes[row.channel]?.note ?? ""));
    if (typed.some(words => pingsEveryone(words) && !saved.includes(words)) && !await view.mentions(startBefore.channel)) who.refuse(PAGE.refuse.everyoneStart);
  }
  // Every welcome card shows the notes too, as a new message in the welcome channel: newly typed ones that ping everyone
  // need Mention Everyone there as well.
  const fresh = rows.some(row => pingsEveryone(row.note) && row.note !== (state.notes[row.channel]?.note ?? ""));
  const welcomeAt = welcomeChannel(before, await ctx.discord.getServer(guild));
  if (fresh && welcomeAt && !await view.mentions(welcomeAt)) who.refuse(PAGE.refuse.everyoneNotes);
  await saveGuideChannels(ctx, core, guild, rows.map(row => row.channel), resolved, { refresh: false });
  if (rows.length) await saveChannelNotes(ctx, core, guild, rows.map(row => row.note), { refresh: false });
  const saved = await saveRules(ctx, core, guild, rules, { refresh: false });
  if (!saved.ok) who.refuse(PAGE.refuse.rules);
  await put(who, core, guild, "startText", text);
  await put(who, core, guild, "discordPage", page);
  const changed = [
    ...(JSON.stringify(before.guide) !== JSON.stringify(rows.map(row => row.channel)) ? ["guide"] : []),
    ...(before.startText !== text ? ["startText"] : []), ...(before.discordPage !== page ? ["discordPage"] : []),
    ...(rows.some(row => state.notes[row.channel]?.note !== row.note) ? ["notes"] : []),
    ...(JSON.stringify(state.rules) !== JSON.stringify(rules) ? ["rules"] : []),
  ];
  const redraw = await mayRedraw(view, ctx, guild, startBefore, changed);
  await welcomeSettingsChanged(guild, changed, ctx, core, { redraw });
  await startEdited(who, ctx, guild, startBefore);
  return { done: redraw ? PAGE.done.guide : PAGE.done.startLater };
}

async function send(args: Args, who: PageCaller, ctx: Ctx, core: WelcomeCore): Promise<{ done: string }> {
  const what = choice(args.what, ["test", "start", "name"] as const, who), guild = who.guild.id, view = viewer(who, ctx);
  await view.staff();
  if (what === "start") {
    const channel = idArg(args.welcome_post_channel, who);
    await view.channel(channel, SETTINGS.channel.channelTypes, true);
    // The card posts the saved words. Ones that ping everyone need Mention Everyone in the channel it goes to.
    const settings = await core.settings(guild), saved = await getState(ctx, guild);
    if (startWords(settings.startText, saved.rules, settings.guide.map(id => saved.notes[id]?.note ?? "")).some(pingsEveryone) && !await view.mentions(channel)) who.refuse(PAGE.refuse.everyoneStart);
    const result = await putStartCard(ctx, core, guild, channel);
    if (!result.ok) who.refuse(PAGE.refuse.start);
    return { done: resultWords(result.text, result.replaced === "none" ? PAGE.done.start : PAGE.done.replaced) };
  }
  // The free row checks come before any target or channel lookup. A stale button grants nothing.
  const target = what === "name" ? idArg(args.member, who, PAGE.refuse.name) : null;
  if (target) {
    const join = await getJoin(ctx, guild, target);
    if (!join || join.joined_at < Date.now() - REJOIN_MS || join.left_at !== null || join.state !== "hidden" || join.named) who.refuse(PAGE.refuse.name);
    const member = await core.member(guild, target).catch(() => who.refuse(PAGE.refuse.memberRead));
    if (!member) who.refuse(PAGE.refuse.name);
  }
  const channel = welcomeChannel(await core.settings(guild), await ctx.discord.getServer(guild));
  if (!channel) who.refuse(PAGE.refuse.noChannel);
  await view.channel(channel, SETTINGS.channel.channelTypes, true);
  // The card posts the saved words and notes: ones that ping everyone need the presser to have Mention Everyone here.
  const saved = await core.settings(guild), notes = Object.values((await getState(ctx, guild)).notes).map(entry => entry.note);
  if ([saved.title, saved.message, ...notes].some(pingsEveryone) && !await view.mentions(channel)) who.refuse(PAGE.refuse.everyone);
  if (what === "test") {
    if (await core.cooldown(guild, who.user.id, "welcome-test", 20_000) > 0) who.refuse(PAGE.refuse.cooldown);
    const member = await core.member(guild, who.user.id);
    const result = await sendTest(ctx, core, guild, { ...who.user, ...(member?.avatar ? { avatar: member.avatar } : {}) });
    if (!result.ok) who.refuse(PAGE.refuse.test);
    return { done: resultWords(result.text, PAGE.done.test) };
  }
  const result = await nameThem(ctx, core, guild, who.user.id, target!);
  if (!result.ok) who.refuse(PAGE.refuse.name);
  const after = await getJoin(ctx, guild, target!);
  // The welcome is posted, or waits in the batch for its timer. A kept post problem with nobody waiting means Discord refused it.
  if (after?.state !== "waiting" && (await getState(ctx, guild)).postProblem) who.refuse(PAGE.refuse.nameSend);
  return { done: after?.state === "waiting" ? PAGE.done.nameWaiting : resultWords(result.text, PAGE.done.name) };
}

// Closed, explicitly typed schemas keep the all-in-one typecheck small. A Message has the finite layout the card
// helpers return: a container with text, sections, a gallery and button rows; a goodbye is one text part.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, boolean: JsonSchema = { type: "boolean" };
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const array = (items: JsonSchema, maxItems?: number): JsonSchema => ({ type: "array", items, ...(maxItems === undefined ? {} : { maxItems }) });
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const oneOf = (...values: string[]): JsonSchema => ({ type: "string", enum: values });
const id: JsonSchema = { type: "string", maxLength: 20 };
const guideInputRow: JsonSchema = object({ channel: id, note: string, id: string }, ["channel"]);
const ruleInputRow: JsonSchema = object({ text: string, id: string }, ["text"]);
const guideInput: JsonSchema = object({ start_text: string, welcome_guide: array(guideInputRow, SETTINGS.guide.max), welcome_rules: array(ruleInputRow, MAX_RULES), discord_page: oneOf("none", "customize", "browse", "guide") });
const cardFields: Record<string, JsonSchema> = { welcome_channel: id, title: string, welcome_emoji: string, message: string, welcome_color: integer, picture: string };
const goodbyeFields: Record<string, JsonSchema> = { welcome_goodbye_channel: id, goodbye_message: string };
const previewInput: JsonSchema = object({ kind: oneOf("welcome", "goodbye"), part: oneOf("card", "goodbye"), ...cardFields, ...goodbyeFields }, ["kind"]);
// A row being typed may have no channel or words yet: the preview skips it, and Save refuses it.
const guideDraftRow: JsonSchema = object({ channel: id, note: string, id: string }, []);
const ruleDraftRow: JsonSchema = object({ text: string, id: string }, []);
const startPreviewInput: JsonSchema = object({ start_text: string, welcome_guide: array(guideDraftRow, SETTINGS.guide.max), welcome_rules: array(ruleDraftRow, MAX_RULES), discord_page: oneOf("none", "customize", "browse", "guide") }, []);
const saveInput: JsonSchema = object({ part: oneOf("card", "when", "sayHi", "checkNames", "roles", "agree", "goodbyeOn", "goodbye", "log", "dmOn", "dm"), dm_message: string,
  on: boolean, ...cardFields, ...goodbyeFields, when: oneOf("auto", "join", "rules", "verified"), welcome_roles: array(id, SETTINGS.autoRoles.max),
  welcome_delay: { type: "number" }, welcome_bot_roles: array(id, SETTINGS.botRoles.max), welcome_agree_role: id, welcome_log_channel: id }, ["part"]);
const sendInput: JsonSchema = object({ what: oneOf("test", "start", "name"), welcome_post_channel: id, member: id }, ["what"]);
const peopleInput: JsonSchema = object({ show: oneOf("all", "welcomed", "hidden", "waiting", "left"), q: string, page: { type: "integer", maximum: 1_000_000 }, limit: integer }, []);
const overviewOutput: JsonSchema = object({
  ...fields(integer, "joined welcomed left waiting hidden color delay"), ...fields(boolean, "say_hi check_names verifies goodbye has_dm dm all_ok"),
  ...fields(string, "waiting_hint all_ok_line channel title emoji message picture when agree_role start_text discord_page goodbye_channel goodbye_message log_channel test_line roles_line menus_line start_line dm_message dm_line"),
  checks: array(object(fields(string, "id tag tone text channel"), ["id", "tag", "tone", "text"])), days: array(object({ ...fields(string, "id day"), joined: integer, left: integer })),
  when_choices: array(object(fields(string, "label value"))), roles: array(string), bot_roles: array(string),
  guide: array(object(fields(string, "id channel note"))), rules: array(object(fields(string, "id text"))),
}, ["joined", "welcomed", "left", "waiting", "hidden", "color", "delay", "say_hi", "check_names", "verifies", "goodbye", "waiting_hint", "channel", "title", "emoji", "message", "picture", "when", "agree_role", "start_text", "discord_page", "goodbye_channel", "goodbye_message", "log_channel", "test_line", "start_line", "has_dm", "dm", "dm_message", "checks", "all_ok", "all_ok_line", "days", "when_choices", "roles", "bot_roles", "guide", "rules"]);
const buttonOutput: JsonSchema = object({ type: oneOf("button"), ...fields(string, "customId label style emoji url"), disabled: boolean }, ["type", "label"]);
const partProperties: Record<string, JsonSchema> = { type: oneOf("text", "section", "gallery", "row"), content: string, text: array(string),
  accessory: object({ type: oneOf("thumbnail"), url: string, description: string }, ["type", "url"]),
  items: array(object({ url: string, description: string }, ["url"])), components: array(buttonOutput) };
const partOutput: JsonSchema = object(partProperties, ["type"]);
const layoutOutput: JsonSchema = object({ type: oneOf("container", "text"), content: string, accentColor: integer, components: array(partOutput) }, ["type"]);
const previewOutput: JsonSchema = object({ card: object({ layout: array(layoutOutput), ephemeral: boolean }, ["layout"]) });
const peopleOutput: JsonSchema = object({ rows: array(object({ ...fields(string, "id user_id name avatar status tone roles_line"), joined_at: integer, can_name: boolean })), total: integer });
const doneOutput: JsonSchema = object({ done: string });
const emptyOverview = {
  joined: 0, welcomed: 0, left: 0, waiting: 0, hidden: 0, waiting_hint: PAGE.noneWaiting, checks: [], days: [],
  channel: "", title: SETTINGS.title.default, emoji: SETTINGS.emoji.default, message: SETTINGS.message.default, color: SETTINGS.accent.default,
  picture: SETTINGS.picture.default, when: SETTINGS.when.default, when_choices: choicesFor(false), say_hi: SETTINGS.sayHi.default, check_names: SETTINGS.checkNames.default,
  roles: [], delay: SETTINGS.roleDelay.default, bot_roles: [], agree_role: "", verifies: false, start_text: SETTINGS.startText.default, guide: [], rules: [],
  discord_page: SETTINGS.discordPage.default, goodbye: SETTINGS.goodbye.default, goodbye_channel: "", goodbye_message: SETTINGS.goodbyeMessage.default, log_channel: "",
  all_ok: false, all_ok_line: "", test_line: PAGE.noTestChannel, start_line: PAGE.startMissing, has_dm: false, dm: false, dm_message: SETTINGS.dmMessage.default,
};

export const welcomeUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, output: overviewOutput, empty: emptyOverview, run: overview },
    preview: { needs, input: previewInput, output: previewOutput, empty: { card: { layout: [{ type: "text", content: "" }] } }, run: preview },
    start_preview: { needs, input: startPreviewInput, output: previewOutput, empty: { card: { layout: [{ type: "text", content: "" }] } }, run: startPreview },
    people: { needs, input: peopleInput, output: peopleOutput, empty: { rows: [], total: 0 }, run: people },
  },
  methods: {
    save: { needs, input: saveInput, output: doneOutput, run: save },
    guide: { needs, input: guideInput, output: doneOutput, run: guide },
    send: { needs, input: sendInput, output: doneOutput, run: send },
  },
};
