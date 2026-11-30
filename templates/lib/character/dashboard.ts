// The character's dashboard reads and actions. Reads stay in this server and change nothing; actions call the same
// plain functions as /settings and the memories card. Notes are never read here: only who has them and how many.
// copy.ts keeps the page's words (PAGE).
import type { Ctx, JsonSchema } from "camel-bots";
import { errorText, fitText, joinList, type ModuleUi, type PageCaller } from "../core/index.ts";
import { PAGE } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import { DM_CHAT, OTHERS_DAILY_REPLIES, PICTURES } from "./config.ts";
import { SETTINGS, settingsChanged, type CharacterCore } from "./settings.ts";
import { forgetNotes, forgetServer } from "./memory.ts";
import { DAY, dailyCap, nextMidnight, othersServer, utcDay } from "./store.ts";
import { restSaid, restingUntil } from "./converse.ts";

type Args = Record<string, unknown>;
type Row = Record<string, unknown>;
type Key = keyof typeof SETTINGS;
const needs = ["manageServer"] as const;
const keys = Object.keys(SETTINGS) as Key[];
const cleanText = (text: string) => text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
const bare = (text: string) => text.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, "");
/** Discord markup (a mention, a timestamp, a command pill), whatever is inside, so an emptied `<@>` goes too (as dice's). */
const unmark = (text: string) => text.replace(/<(?:@[!&]?|#|t:|\/)[^<>]*>/g, "");
function shown(text: string, max: number): string {
  text = bare(cleanText(text));
  let before = "";
  while (text !== before) {
    before = text;
    text = unmark(text).replace(/(?<!\d)\d{15,}(?!\d)/g, "");
  }
  return fitText(text.replace(/[ \t]+/g, " ").trim(), max);
}
const sentence = (text: string) => text ? text[0]!.toUpperCase() + text.slice(1) + (/[.!?]$/.test(text) ? "" : ".") : "";

function here(who: PageCaller): string {
  if (!/^\d{15,21}$/.test(who.guild.id)) who.refuse(PAGE.reload);
  return who.guild.id;
}

function memberArg(value: unknown, who: PageCaller): string {
  if (typeof value !== "string" || !/^\d{15,21}$/.test(value) || BigInt(value) >= 2n ** 64n) who.refuse(PAGE.reload);
  return value;
}

function pageOf(args: Args) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 25, 50);
  return { limit, offset: (page - 1) * limit };
}

const logKey = (guild: string) => `character:log:${guild}`;
const isRow = (value: unknown): value is Row => value !== null && typeof value === "object" && !Array.isArray(value);

async function addLog(ctx: Ctx, guild: string, who: PageCaller, what: string, member?: string): Promise<void> {
  const saved = await ctx.kv.get(logKey(guild));
  const rows = Array.isArray(saved) ? saved : [];
  const first = rows[0];
  const n = isRow(first) && typeof first.n === "number" && Number.isSafeInteger(first.n) ? first.n + 1 : 1;
  await ctx.kv.set(logKey(guild), [{ n, at: Date.now(), by: shown(who.user.name, 40), by_id: who.user.id, what,
    ...(member ? { member } : {}),
  }, ...rows].slice(0, 30));
}

async function changes(ctx: Ctx, guild: string): Promise<Row[]> {
  const saved = await ctx.kv.get<unknown>(logKey(guild));
  if (!Array.isArray(saved)) return [];
  const rows: Row[] = [];
  for (const item of saved.slice(0, 30)) {
    if (!isRow(item) || typeof item.n !== "number" || !Number.isSafeInteger(item.n) || typeof item.at !== "number" || !Number.isFinite(item.at)) continue;
    rows.push({ id: item.n, at: item.at, by: shown(typeof item.by === "string" ? item.by : "", 40) || PAGE.log.someone,
      what: shown(typeof item.what === "string" ? item.what : "", 200),
      ...(typeof item.member === "string" && /^\d{15,21}$/.test(item.member) ? { member: item.member } : {}),
    });
  }
  return rows;
}

const choices = (values: Readonly<Record<string, string>>) => Object.entries(values).map(([value, words]) => ({ label: PAGE.choiceLabels[value] ?? words.split(".")[0]!, value }));
const likes = CHARACTER.likes.map(text => shown(text, 300)).filter(Boolean);
const dislikes = CHARACTER.dislikes.map(text => shown(text, 300)).filter(Boolean);
const backstory = shown(CHARACTER.backstory, 1000);
const BASE = {
  name: shown(CHARACTER.name, 80), one_line: sentence(shown(CHARACTER.oneLine, 300)),
  personality: CHARACTER.personality.map(text => shown(text, 300)).join("\n"),
  speech: [...CHARACTER.speech, CHARACTER.length].map(text => shown(text, 300)).join("\n"),
  ...(likes.length ? { likes: sentence(joinList(likes)) } : {}),
  ...(dislikes.length ? { dislikes: sentence(joinList(dislikes)) } : {}), ...(backstory ? { backstory } : {}),
  dm_chat: DM_CHAT, dm_line: DM_CHAT ? PAGE.dmOn : PAGE.dmOff, pictures_shown: PICTURES,
  memory: SETTINGS.memory.default, pictures: SETTINGS.pictures.default, starter: SETTINGS.starter.default,
  starter_line: PAGE.starterNeedsChannel,
  chat_channels: [], quiet_channels: [], join_in: SETTINGS.joinIn.default, content: SETTINGS.content.default,
  daily_replies: SETTINGS.dailyReplies.default, server_notes: SETTINGS.serverNotes.default,
  join_choices: choices(SETTINGS.joinIn.choices), content_choices: choices(SETTINGS.content.choices),
  replies_today: 0, replies_cap: SETTINGS.dailyReplies.default, people_week: 0, people_kept: 0, notes_kept: 0, changes: [],
};

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: CharacterCore): Promise<Row> {
  const guild = here(who);
  const { starter_line, ...base } = BASE;
  const now = Date.now(), settings = await core.settings(guild);
  const [today] = await ctx.sql.query<{ replies: number }>("select replies from character_servers where guild_id = ? and day = ?", guild, utcDay(now));
  const [week] = await ctx.sql.query<{ n: number }>("select count(*) as n from character_people where guild_id = ? and last_at > ?", guild, now - 7 * DAY);
  const [kept] = await ctx.sql.query<{ notes: number; people: number }>("select count(*) as notes, count(distinct user_id) as people from character_notes where guild_id = ?", guild);
  const replies = today?.replies ?? 0, cap = dailyCap(ctx, settings), notes = kept?.notes ?? 0, people = kept?.people ?? 0;
  const resting = await restingUntil(ctx, now) ? await restSaid(ctx, now) : null;
  return {
    ...base, memory: settings.memory, pictures: settings.pictures, starter: settings.starter,
    chat_channels: settings.chatChannels, quiet_channels: settings.quietChannels, join_in: settings.joinIn,
    content: settings.content, daily_replies: cap, server_notes: cleanText(settings.serverNotes),
    replies_today: Math.min(replies, cap), replies_cap: cap, people_week: week?.n ?? 0, people_kept: people, notes_kept: notes,
    ...(resting ? { state: PAGE.resting, state_tone: "warning", state_line: PAGE.restingLine(resting.said), ...(resting.back ? { back_at: resting.back } : {}) }
      : replies >= cap ? { state: PAGE.restingHere, state_tone: "warning", state_line: PAGE.restingHereLine, back_at: nextMidnight(now) }
        : { state: PAGE.ready, state_tone: "success" }),
    ...(resting || replies >= cap ? { replies_tone: "warning" } : {}),
    ...(resting ? { replies_hint: PAGE.repliesPaused } : {}),
    ...(settings.starter && !settings.chatChannels.length ? { starter_line } : {}),
    ...(!settings.memory ? { memory_line: PAGE.memoryOffLine } : {}),
    memories_line: PAGE.memoriesLine(core.command("memories")),
    ...(notes ? { forget_line: PAGE.forgetServerLine(notes, people, settings.memory) } : {}), changes: await changes(ctx, guild),
  };
}

type PersonRow = { user_id: string; notes: number; days: number | null; last_at: number | null; memory_off: number | null; total: number };
async function people(args: Args, who: PageCaller, ctx: Ctx, _core: CharacterCore): Promise<Row> {
  const guild = here(who);
  const show = args.show === undefined ? "notes" : args.show;
  if (show !== "notes" && show !== "off") who.refuse(PAGE.reload);
  const { limit, offset } = pageOf(args);
  const rows = show === "notes" ? await ctx.sql.query<PersonRow>(
    `select n.user_id, n.notes, coalesce(p.days, n.days) as days, coalesce(p.last_at, n.noted) as last_at, p.memory_off, count(*) over () as total
     from (select user_id, count(*) as notes, count(distinct at / 86400000) as days, max(at) as noted from character_notes where guild_id = ? group by user_id) n
     left join character_people p on p.guild_id = ? and p.user_id = n.user_id
     order by coalesce(p.last_at, n.noted) desc, n.user_id limit ? offset ?`, guild, guild, limit, offset,
  ) : await ctx.sql.query<PersonRow>(
    `select p.user_id, coalesce(n.notes, 0) as notes, p.days, p.last_at, p.memory_off, count(*) over () as total
     from character_people p left join (select user_id, count(*) as notes from character_notes where guild_id = ? group by user_id) n on n.user_id = p.user_id
     where p.guild_id = ? and p.memory_off = 1
     order by p.last_at desc, p.user_id limit ? offset ?`, guild, guild, limit, offset,
  );
  let total = rows[0]?.total ?? 0;
  if (!rows.length && offset) {
    const [count] = await ctx.sql.query<{ n: number }>(show === "notes"
      ? "select count(distinct user_id) as n from character_notes where guild_id = ?"
      : "select count(*) as n from character_people where guild_id = ? and memory_off = 1", guild);
    total = count?.n ?? 0;
  }
  return { rows: rows.map(row => ({ id: row.user_id, member: row.user_id, notes: row.notes,
    ...(row.days !== null ? { days: row.days } : {}), ...(row.last_at !== null ? { last_at: row.last_at } : {}),
    ...(row.memory_off ? { memory: PAGE.offForThem, memory_tone: "warning" } : {}),
  })), total };
}

async function person(args: Args, who: PageCaller, ctx: Ctx, core: CharacterCore): Promise<Row> {
  const guild = here(who);
  const member = memberArg(args.member, who);
  const [row] = await ctx.sql.query<{ notes: number; first_at: number | null; last_at: number | null; days: number | null; memory_off: number | null }>(
    `select n.notes, p.first_at, coalesce(p.last_at, n.noted) as last_at, coalesce(p.days, n.days) as days, p.memory_off
     from (select count(*) as notes, count(distinct at / 86400000) as days, max(at) as noted from character_notes where guild_id = ? and user_id = ?) n
     left join character_people p on p.guild_id = ? and p.user_id = ?`, guild, member, guild, member,
  );
  const notes = row?.notes ?? 0, memory_off = !!row?.memory_off;
  return { notes, memory_off,
    ...(row?.first_at != null ? { first_at: row.first_at } : {}), ...(row?.last_at != null ? { last_at: row.last_at } : {}),
    ...(row?.days != null ? { days: row.days } : {}), ...(memory_off ? { off_line: PAGE.theyTurnedOff } : {}),
    ...(notes ? { forget_line: PAGE.forgetPersonLine(notes, memory_off ? { next: "theyOff" }
      : !(await core.settings(guild)).memory ? { next: "serverOff" } : { next: "new", command: core.command("memories") }) }
      : { none_line: PAGE.noNotes }),
  };
}

const inputName = (key: Key) => ["channel", "channels", "role", "roles", "duration"].includes(SETTINGS[key].kind) ? `character_${key}` : key;
const safeWords = (words: string, fallback: string) => !words || words.length > 200 || !words.endsWith(".") || /<@|<#|<t:|<\/|\d{15,}/.test(words) ? fallback : words;

async function set(args: Args, who: PageCaller, ctx: Ctx, core: CharacterCore): Promise<{ done: string }> {
  const guild = here(who);
  const given = keys.filter(key => Object.prototype.hasOwnProperty.call(args, inputName(key)));
  if (!given.length) who.refuse(PAGE.reload);
  if (given.includes("pictures") && !PICTURES) who.refuse(PAGE.noPictures);
  // In someone else's server (a public link, a stranger's on the bot's own app) Replies a day goes no higher.
  if (othersServer(ctx) && typeof args.dailyReplies === "number" && args.dailyReplies > OTHERS_DAILY_REPLIES) who.refuse(PAGE.othersDailyReplies(OTHERS_DAILY_REPLIES));
  const before = JSON.parse(JSON.stringify(await core.settings(guild))) as Row;
  for (const key of given) {
    const value = args[inputName(key)];
    // The page shows cleaned text, so saving it untouched must keep the original setting.
    if (key === "serverNotes" && value === cleanText(before.serverNotes as string)) continue;
    // These handlers can exist without the page's pickers. Check new channels here; held ids need no read.
    const channels = key === "chatChannels" || key === "quietChannels";
    const checked = channels
      ? await core.checkSettingIn(guild, key, value).catch(() => who.refuse(PAGE.cantReadChannels))
      : core.checkSetting(key, value);
    // Well-formed channels that aren't this server's listed ones: from the page, that's a newly picked thread, whose
    // read the character can't make (neither `channels` nor `manageChannels`).
    if (!checked.ok && channels && core.checkSetting(key, value).ok) who.refuse(PAGE.channelsNotListed);
    if (!checked.ok) who.refuse(safeWords(checked.words, PAGE.reload));
    await core.setSetting(guild, key, checked.value);
  }
  // Core updates its settings cache on each setSetting, so this includes this event's writes.
  const after = await core.settings(guild);
  const changed = given.filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
  if (changed.length) {
    try {
      await ctx.sql.transaction(() => settingsChanged(guild, changed, ctx, core));
    } catch (error) {
      console.error("[character] settingsChanged after a page save failed: " + errorText(error));
    }
    const key = changed[0]!;
    await addLog(ctx, guild, who, changed.length === 1 && SETTINGS[key].kind === "toggle"
      ? PAGE.log.turned(SETTINGS[key].label, after[key] as boolean) : PAGE.log.changed(changed.map(key => SETTINGS[key].label)));
  }
  const key = given[0]!;
  if (given.length === 1 && changed.length && (key === "memory" || key === "pictures" || key === "starter")) return { done: PAGE.toggled[key][after[key] ? "on" : "off"] };
  return { done: PAGE.saved };
}

async function forget(args: Args, who: PageCaller, ctx: Ctx, _core: CharacterCore): Promise<{ done: string }> {
  const guild = here(who);
  const picked = args.character_member !== undefined;
  if (picked && (args.member !== undefined || args.scope !== "person")) who.refuse(PAGE.reload);
  if (!picked && (typeof args.count !== "number" || !Number.isInteger(args.count) || args.count < 0)) who.refuse(PAGE.reload);
  if (args.scope === "person") {
    const member = memberArg(picked ? args.character_member : args.member, who);
    const [row] = await ctx.sql.query<{ n: number }>("select count(*) as n from character_notes where guild_id = ? and user_id = ?", guild, member);
    const n = row?.n ?? 0;
    if (!n) who.refuse(PAGE.noNotes);
    if (!picked && n !== args.count) who.refuse(PAGE.changed);
    const gone = await forgetNotes(ctx, guild, member);
    await addLog(ctx, guild, who, PAGE.log.forgotPerson(gone), member);
    return { done: PAGE.forgotPerson(gone) };
  }
  if (args.scope !== "server" || args.member !== undefined) who.refuse(PAGE.reload);
  const [row] = await ctx.sql.query<{ notes: number; people: number }>("select count(*) as notes, count(distinct user_id) as people from character_notes where guild_id = ?", guild);
  const notes = row?.notes ?? 0, people = row?.people ?? 0;
  if (!notes) who.refuse(PAGE.noNotesHere);
  if (notes !== args.count) who.refuse(PAGE.changedServer(notes, people));
  const gone = await forgetServer(ctx, guild);
  await addLog(ctx, guild, who, PAGE.log.forgotServer(gone.notes, gone.people));
  return { done: PAGE.forgotServer(gone.notes, gone.people) };
}

// Closed schemas list every field the page reads. Optional fields are absent, never null.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const strings: JsonSchema = { type: "array", items: string };
const member: JsonSchema = { type: "string", maxLength: 20 };
const choiceRows: JsonSchema = { type: "array", items: object({ label: string, value: string }) };
const overviewFields: Record<string, JsonSchema> = {
  ...fields(string, "name one_line personality speech likes dislikes backstory dm_line join_in content server_notes state state_tone state_line replies_tone replies_hint starter_line memory_line memories_line forget_line"),
  ...fields(boolean, "dm_chat pictures_shown memory pictures starter"),
  ...fields(integer, "daily_replies replies_today replies_cap people_week people_kept notes_kept"),
  back_at: number, chat_channels: strings, quiet_channels: strings, join_choices: choiceRows, content_choices: choiceRows,
  changes: { type: "array", items: object({ id: integer, at: number, ...fields(string, "by what member") }, ["id", "at", "by", "what"]) },
};
const optionalOverview = "state state_tone state_line back_at replies_tone replies_hint likes dislikes backstory starter_line memory_line memories_line forget_line".split(" ");
function schemaOf(setting: typeof SETTINGS[Key]): JsonSchema {
  switch (setting.kind) {
    case "toggle": return boolean;
    case "channels": return { type: "array", items: member, maxItems: 50 };
    case "choice": return oneOf(...Object.keys(setting.choices));
    case "number": return setting.integer ? integer : number;
    case "text": return string;
  }
}
const setFields: Record<string, JsonSchema> = Object.fromEntries(keys.map(key => [inputName(key), schemaOf(SETTINGS[key])]));
const method = (input: JsonSchema, run: typeof set) => ({ needs, input, output: object({ done: string }), run });

export const dashboardUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview, empty: BASE, output: object(overviewFields, Object.keys(overviewFields).filter(key => !optionalOverview.includes(key))) },
    people: { needs, run: people, empty: { rows: [], total: 0 },
      input: object({ show: oneOf("notes", "off"), page: { type: "integer", maximum: 1000 }, limit: integer }, []),
      output: object({ rows: { type: "array", items: object({ ...fields(string, "id member memory memory_tone"), notes: integer, days: integer, last_at: number }, ["id", "member", "notes"]) }, total: integer }),
    },
    person: { needs, run: person, input: object({ member }), empty: { notes: 0, memory_off: false, none_line: PAGE.noNotes },
      output: object({ notes: integer, memory_off: boolean, first_at: number, last_at: number, days: integer, ...fields(string, "off_line none_line forget_line") }, ["notes", "memory_off"]),
    },
  },
  methods: {
    set: method(object(setFields, []), set),
    forget: method(object({ scope: oneOf("person", "server"), member, character_member: member, count: { type: "integer", minimum: 0 } }, ["scope"]), forget),
  },
};
