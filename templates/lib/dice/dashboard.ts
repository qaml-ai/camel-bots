// The dice page reads this server's rolls and counts. Its methods never post to Discord.
import type { Ctx, JsonSchema } from "camel-bots";
import { escapeMarkdown, fitText, localDate, type Core, type ModuleUi, type PageCaller } from "../core/index.ts";
import { COPY, PAGE } from "./copy.ts";
import { keptD20, parseNotation, plainDice, roll, singleDie } from "./notation.ts";
import { avatarFor, checkSaved, cleanName, clearHistory, isName, readLog, readPlayers, readSaved, readStats, savedVersion, writeSaved, type SavedRoll } from "./store.ts";

const DAY = 86_400_000;
const needs = ["manageServer"] as const;
type Args = Record<string, unknown>;

function pageOf(args: Args, most: number) {
  const whole = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value >= 1;
  const page = whole(args.page) ? args.page as number : 1;
  const limit = Math.min(whole(args.limit) ? args.limit as number : 25, most);
  return { limit, offset: (page - 1) * limit };
}

function choice<T extends string>(value: unknown, choices: readonly T[], who: PageCaller, fallback: T): T {
  if (value === undefined) return fallback;
  if (typeof value !== "string" || !choices.includes(value as T)) who.refuse(PAGE.reload);
  return value as T;
}

function textArg(value: unknown, who: PageCaller): string {
  if (value === undefined) return "";
  if (typeof value !== "string") who.refuse(PAGE.reload);
  return value;
}

const search = (args: Args, who: PageCaller) => textArg(args.q, who).trim().toLowerCase().slice(0, 100);

function rollWords(notation: string): string {
  const parsed = parseNotation(notation);
  if ("error" in parsed) return notation;
  if (parsed.shown !== parsed.notation) return parsed.shown;
  const [term] = parsed.terms;
  return parsed.terms.length === 1 && term?.kind === "dice" && term.count === 1 && !term.keep ? `a ${parsed.notation}` : parsed.notation;
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: Core) {
  const guild = who.guild.id, zone = await core.timezone(guild), now = Date.now(), today = localDate(now, zone);
  const stats = await readStats(ctx.kv, guild), saved = await readSaved(ctx.kv, guild);
  const dates = new Set(Array.from({ length: 7 }, (_, k) => localDate(now - k * DAY, zone)));
  let week = 0, n20 = 0, n1 = 0;
  for (const date of dates) { const day = stats.days[date]; if (day) { week += day.r; n20 += day.n20; n1 += day.n1; } }
  const month = today.slice(0, 7);
  const hasRolls = Object.entries(stats.days).some(([date, day]) => date.startsWith(`${month}-`) && day.r > 0);
  const days = hasRolls ? Array.from({ length: Number(today.slice(8)) }, (_, index) => {
    const id = `${month}-${String(index + 1).padStart(2, "0")}`, day = stats.days[id];
    return { id, day: PAGE.day(index + 1), other: Math.max(0, (day?.r ?? 0) - (day?.n20 ?? 0) - (day?.n1 ?? 0)), n20: day?.n20 ?? 0, n1: day?.n1 ?? 0 };
  }) : [];
  // `saved` is the Form's list as it edits it; `saved_rows` the same rolls for the Table, each with an id.
  const rows = saved.map(({ name, dice, note }) => ({ name, dice, ...(note ? { note } : {}) }));
  // `history`: how many rolls and coin flips were kept since the last clear (shows Clear roll history), left out at 0.
  return { week, n20, n1, saved_count: saved.length, saved: rows, saved_rows: rows.map(row => ({ id: row.name, ...row })), saved_version: savedVersion(saved), days,
    ...(stats.n ? { history: stats.n } : {}),
    // While the tile counts a natural 20, the last one was in its 7 days: who and when, under it.
    ...(n20 > 0 && stats.l20 ? { n20_line: PAGE.lastTwenty(stats.l20.n || PAGE.someone, PAGE.ago(Math.max(0, now - stats.l20.at))) } : {}),
    help_line: PAGE.help(`/${core.command("roll", "fun")}`, `/${core.command("rolls", "fun")}`) };
}

async function rolls(args: Args, who: PageCaller, ctx: Ctx, core: Core) {
  const show = choice(args.show, ["all", "n20", "n1", "coin"] as const, who, "all"), q = search(args, who);
  const { limit, offset } = pageOf(args, 50), guild = who.guild.id;
  const month = localDate(Date.now(), await core.timezone(guild)).slice(0, 7);
  const players = new Map((await readPlayers(ctx.kv, guild, month)).map(player => [player.id, player]));
  const found = (await readLog(ctx.kv, guild)).filter(entry => {
    if (show === "coin" && !("c" in entry)) return false;
    if (show === "n20" && (!("x" in entry) || entry.f !== 20)) return false;
    if (show === "n1" && (!("x" in entry) || entry.f !== 1)) return false;
    return !q || [entry.n, ...("x" in entry ? [entry.x, entry.s ?? ""] : [])].some(text => text.toLowerCase().includes(q));
  });
  const rows = found.slice(offset, offset + limit).map(entry => ({
    id: String(entry.i), name: cleanName(entry.n) || PAGE.someone, avatar: avatarFor(entry.u, players.get(entry.u)?.a), at: entry.at,
    what: "c" in entry ? PAGE.flipped(entry.c === "h") : entry.s ? PAGE.rolledSaved(escapeMarkdown(entry.s), entry.x, entry.t) : PAGE.rolled(rollWords(entry.x), entry.t),
    // A natural 1 is orange, as on the chart: "warning".
    ...("x" in entry && entry.f === 20 ? { tag: PAGE.natural20, tone: "success" } : "x" in entry && entry.f === 1 ? { tag: PAGE.natural1, tone: "warning" } : {}),
  }));
  return { rows, total: found.length };
}

async function people(args: Args, who: PageCaller, ctx: Ctx, core: Core) {
  const q = search(args, who), { limit, offset } = pageOf(args, 50), guild = who.guild.id;
  const month = localDate(Date.now(), await core.timezone(guild)).slice(0, 7);
  const found = (await readPlayers(ctx.kv, guild, month)).filter(player => !q || player.n.toLowerCase().includes(q))
    .sort((a, b) => b.n20 - a.n20 || a.n1 - b.n1 || b.r - a.r || b.last - a.last || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return { rows: found.slice(offset, offset + limit).map(player => ({ id: player.id, name: cleanName(player.n) || PAGE.someone,
    avatar: avatarFor(player.id, player.a), rolls: player.r, n20: player.n20, n1: player.n1, last: player.last })), total: found.length };
}

async function save(args: Args, who: PageCaller, ctx: Ctx) {
  if (!Array.isArray(args.dice_rolls) || typeof args.version !== "string") who.refuse(PAGE.reload);
  const existing = await readSaved(ctx.kv, who.guild.id);
  // The list as this page opened it, else someone saved since: their rolls would go without a word.
  if (args.version !== savedVersion(existing)) who.refuse(PAGE.savedChanged);
  const checked = checkSaved(args.dice_rolls, existing, who.user.id, Date.now());
  if ("refuse" in checked) who.refuse(checked.refuse);
  await writeSaved(ctx.kv, who.guild.id, checked.rolls);
  return { done: PAGE.saved(checked.rolls.length) };
}

/** Try a roll: notation, or a saved roll's name as /roll takes one (one read of the list, and only for a name). */
async function tryRoll(args: Args, who: PageCaller, ctx: Ctx) {
  if (typeof args.dice_roll !== "string") who.refuse(PAGE.reload);
  let parsed = parseNotation(args.dice_roll), saved: SavedRoll | undefined;
  const wanted = args.dice_roll.trim().toLowerCase();
  if ("error" in parsed && parsed.error === "bad" && isName(wanted)) {
    const list = await readSaved(ctx.kv, who.guild.id);
    saved = list.find(row => row.name === wanted);
    if (!saved) who.refuse(list.length ? PAGE.tryNotSaved(wanted) : PAGE.tryBad);
    parsed = parseNotation(saved.dice);
  }
  if ("error" in parsed) who.refuse(parsed.error === "big" ? PAGE.tryBig : PAGE.tryBad);
  const rolled = roll(parsed.terms), d20 = keptD20(rolled), plain = plainDice(rolled);
  const natural = d20 === 20 ? COPY.natural20 : d20 === 1 ? COPY.natural1 : "";
  // A single die says its total once, as its Discord reply does.
  const dice = singleDie(rolled) ? "" : plain.dropped.length ? PAGE.notCounted(plain.kept, plain.dropped) : plain.kept;
  const words = saved ? PAGE.savedRoll(saved.name, parsed.notation) : fitText(rollWords(parsed.notation), 60), done = PAGE.tried(words, rolled.total, dice, natural);
  return { done: done.length <= 200 ? done : PAGE.tried(words, rolled.total, "", natural) };
}

async function clear(_args: Args, who: PageCaller, ctx: Ctx) {
  await clearHistory(ctx.kv, who.guild.id);
  return { done: PAGE.cleared };
}

// Closed schemas describe every field the page reads, leaving optional fields out when there is nothing to say.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const list = (items: JsonSchema): JsonSchema => ({ type: "array", items });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const paging = { q: { type: "string", maxLength: 100 } as JsonSchema, page: { type: "integer", minimum: 1, maximum: 1000 } as JsonSchema,
  limit: { type: "integer", minimum: 1, maximum: 50 } as JsonSchema };
const listOutput = (row: JsonSchema) => object({ rows: list(row), total: integer });
const emptyList = { rows: [], total: 0 };
const method = (input: JsonSchema, run: typeof save) => ({ needs, input, output: object({ done: string }), run });

export const dashboardUi: ModuleUi = {
  data: {
    overview: { needs, run: overview, empty: { week: 0, n20: 0, n1: 0, saved_count: 0, saved: [], saved_rows: [], saved_version: savedVersion([]), days: [] },
      output: object({ ...fields(integer, "week n20 n1 saved_count history"), saved: list(object(fields(string, "name dice note"), ["name", "dice"])),
        saved_rows: list(object(fields(string, "id name dice note"), ["id", "name", "dice"])), saved_version: string,
        days: list(object({ ...fields(string, "id day"), ...fields(integer, "other n20 n1") })), ...fields(string, "help_line n20_line") }, ["week", "n20", "n1", "saved_count", "saved", "saved_version", "days"]) },
    rolls: { needs, run: rolls, empty: emptyList, input: object({ ...paging, show: oneOf("all", "n20", "n1", "coin") }, []),
      output: listOutput(object({ ...fields(string, "id name avatar what tag"), at: number, tone: oneOf("success", "warning") }, ["id", "name", "avatar", "at", "what"])) },
    people: { needs, run: people, empty: emptyList, input: object(paging, []),
      output: listOutput(object({ ...fields(string, "id name avatar"), ...fields(integer, "rolls n20 n1"), last: number })) },
  },
  methods: {
    save: method(object({ dice_rolls: list(object({ name: { type: "string", maxLength: 100 }, dice: { type: "string", maxLength: 200 }, note: { type: "string", maxLength: 500 } }, ["name", "dice"])),
      version: { type: "string", maxLength: 40 } }), save),
    try: method(object({ dice_roll: { type: "string", maxLength: 200 } }), tryRoll),
    clear: method(object({}), clear),
  },
};
