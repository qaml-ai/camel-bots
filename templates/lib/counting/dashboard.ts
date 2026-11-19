// Counting's dashboard. Reads never make a channel row or call Discord; actions share the command and settings path.
import type { Ctx, JsonSchema } from "camel-bots";
import { fitText, type ModuleUi, type PageCaller, type PostResult } from "../core/index.ts";
import { PAGE } from "./copy.ts";
import { RESTORE_MAX, restoreCount, settingsChanged, type RestoreResult } from "./count.ts";
import { SAVE_EVERY, SAVES_MAX, nextNumber } from "./rules.ts";
import type { CountingCore, SETTINGS } from "./settings.ts";
import { countCounters, findChannel, listCounters } from "./store.ts";

const needs = ["manageServer"] as const;
type Args = Record<string, unknown>;
type Row = Record<string, string | number | boolean>;
type Rule = "turns" | "resets" | "saves" | "react";
const rules: readonly Rule[] = ["turns", "resets", "saves", "react"];
// As core's channel setting: Discord's picker restricts the kind too, checked again in channel().
const isChannelId = (id: string) => /^\d{17,20}$/.test(id);
const cleanText = (text: string) => text.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
/** Plain names in sentences cannot contain markdown, mentions, bare Discord ids or text-direction controls. */
const bare = (name: string) => fitText(cleanText(name)
  .replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "")
  .replace(/<[^>]*>|\d{15,}/g, "")
  .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
  .replace(/[\\`*_~|<>#\[\]]/g, "").replace(/\s+/g, " ").trim(), 80) || PAGE.member;

function agoWords(ms: number): string {
  const units: Array<[number, string]> = [[365 * 86_400_000, "year"], [30 * 86_400_000, "month"], [7 * 86_400_000, "week"],
    [86_400_000, "day"], [3_600_000, "hour"], [60_000, "minute"]];
  for (const [size, unit] of units) if (ms >= size) return PAGE.ago(Math.floor(ms / size), unit);
  return PAGE.justNow;
}

function pageOf(args: Args) {
  const whole = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 1;
  const limit = Math.min(whole(args.limit) ? args.limit : 25, 25);
  const page = whole(args.page) && args.page <= Math.floor(Number.MAX_SAFE_INTEGER / 25) ? args.page : 1;
  return { limit, offset: (page - 1) * limit };
}

function avatarOf(id: string): string {
  return `https://cdn.discordapp.com/embed/avatars/${/^\d{15,21}$/.test(id) ? Number((BigInt(id) >> 22n) % 6n) : 0}.png`;
}

/** The newest problem as one PAGE sentence; the host's own text and detail never pass through. */
function problemWords(purpose: string): string {
  return (PAGE.problems as Record<string, string>)[purpose] ?? PAGE.problemOther;
}

async function overview(_args: Args, who: PageCaller, ctx: Ctx, core: CountingCore): Promise<Row> {
  const guild = who.guild.id, settings = await core.settings(guild), now = Date.now();
  const row = settings.channel ? await findChannel(ctx, guild, settings.channel) : null;
  const current = row?.current ?? 0, best = row?.best ?? 0, resets = settings.onMistake === "reset";
  const people = await countCounters(ctx, guild);
  const problem = (await core.problems(guild))[0];
  return {
    setup: !settings.channel, ...(settings.channel ? { channel: settings.channel } : {}),
    current, best, saves: row?.saves ?? 0, people, runs: row?.runs ?? 0,
    next_line: PAGE.nextLine(nextNumber(current)), best_line: row && best > 0 ? PAGE.bestLine(agoWords(now - row.best_at)) : PAGE.nobodyYet,
    saves_line: PAGE.savesLine(SAVES_MAX, SAVE_EVERY), people_line: PAGE.peopleLine,
    record_line: PAGE.recordLine(Math.max(0, nextNumber(best) - current)),
    ...(row?.last_user_id ? { last_line: PAGE.lastLine(bare(row.last_name), agoWords(now - row.last_at)) } : {}),
    chasing: best > 0 && current < best, turns: !settings.twice, resets, saves_setting: settings.saves, react: settings.react,
    saves_on: settings.saves && resets, saves_locked: !resets,
    saves_hint: resets ? PAGE.savesHint(SAVE_EVERY, SAVES_MAX) : PAGE.savesLocked,
    set_line: PAGE.setLine(current, nextNumber(current)),
    ...(problem ? { problem_line: problemWords(problem.purpose) } : {}),
  };
}

async function people(args: Args, who: PageCaller, ctx: Ctx) {
  const order = args.order ?? "counts";
  if (order !== "counts" && order !== "mistakes") who.refuse(PAGE.reload);
  if (args.q !== undefined && typeof args.q !== "string") who.refuse(PAGE.reload);
  const { limit, offset } = pageOf(args);
  const q = typeof args.q === "string" ? args.q.trim().slice(0, 100) : "";
  const found = await listCounters(ctx, who.guild.id, offset, limit, q, order);
  return {
    rows: found.rows.map(row => ({ id: row.user_id, user_id: row.user_id, place: Number(row.place),
      name: bare(row.name), avatar: avatarOf(row.user_id), counts: row.counts, mistakes: row.mistakes,
      // Floored: 999 right of 1,000 reads 99%, and 100% means no mistakes at all.
      right: row.counts + row.mistakes > 0 ? Math.floor(100 * row.counts / (row.counts + row.mistakes)) / 100 : 0 })),
    total: found.total,
  };
}

async function rule(args: Args, who: PageCaller, ctx: Ctx, core: CountingCore) {
  if (typeof args.rule !== "string" || !rules.includes(args.rule as Rule) || typeof args.on !== "boolean") who.refuse(PAGE.reload);
  const name = args.rule as Rule, on = args.on, guild = who.guild.id;
  if (name === "saves" && on && (await core.settings(guild)).onMistake !== "reset") who.refuse(PAGE.savesFirst);
  // One literal key per branch keeps core's generic setting types small for the module's typecheck.
  const key = name === "turns" ? "twice" : name === "resets" ? "onMistake" : name;
  if (name === "turns") {
    const checked = core.checkSetting("twice", !on);
    if (!checked.ok) who.refuse(checked.words);
    await core.setSetting(guild, "twice", checked.value);
  } else if (name === "resets") {
    const checked = core.checkSetting("onMistake", on ? "reset" : "ignore");
    if (!checked.ok) who.refuse(checked.words);
    await core.setSetting(guild, "onMistake", checked.value);
  } else if (name === "saves") {
    const checked = core.checkSetting("saves", on);
    if (!checked.ok) who.refuse(checked.words);
    await core.setSetting(guild, "saves", checked.value);
  } else {
    const checked = core.checkSetting("react", on);
    if (!checked.ok) who.refuse(checked.words);
    await core.setSetting(guild, "react", checked.value);
  }
  await settingsChanged(guild, [key], ctx, core);
  return { done: PAGE.rule[name][on ? "on" : "off"] };
}

/** Structured results choose only PAGE words: neither the command's mentions nor post()'s host text can leak. */
function resultWords(result: RestoreResult): string {
  if (result.ok) return PAGE.setDone(result.number, result.next);
  return result.why === "channel" ? PAGE.setNoChannel : PAGE.setRange;
}

function introWords(result: PostResult | undefined): string {
  if (result?.ok) return PAGE.channelOn;
  return result && !result.ok && result.problem === "busy" ? PAGE.introBusy : PAGE.introNotPosted;
}

async function channel(args: Args, who: PageCaller, ctx: Ctx, core: CountingCore) {
  // The picker is named counting_channel (module-prefixed, notice 2); the off button has its own explicit flag.
  if (args.off !== undefined && args.off !== true) who.refuse(PAGE.reload);
  if (args.off === true && args.counting_channel !== undefined) who.refuse(PAGE.reload);
  const id = args.off === true ? "" : args.counting_channel;
  if (typeof id !== "string" || (id !== "" && !isChannelId(id))) who.refuse(PAGE.channelInvalid);
  const guild = who.guild.id;
  if (id === "") {
    const off = core.checkSetting("channel", null);
    if (!off.ok) who.refuse(off.words);
    await core.setSetting(guild, "channel", null);
    await settingsChanged(guild, ["channel"], ctx, core);
    return { done: PAGE.channelOff };
  }
  if ((await core.settings(guild)).channel === id) who.refuse(PAGE.sameChannel);
  // The channel must be this server's, a text one (core.checkSettingIn), even from a picker Field: a bot can have these
  // methods without the page, and then nothing else checks a hand-made call's ids. Checked before the caller's permissions.
  const picked = await core.checkSettingIn(guild, "channel", id).catch(() => who.refuse(PAGE.channelRead));
  if (!picked.ok) who.refuse(picked.words);
  // Checked fresh on every press, in addition to the method's fresh Manage Server gate.
  const permissions = await ctx.discord.memberPermissions(guild, who.user.id, id).catch(() => who.refuse(PAGE.permissionRead));
  if (!permissions?.includes("view") || !permissions.includes("send")) who.refuse(PAGE.channelPermission);
  await core.setSetting(guild, "channel", picked.value);
  return { done: introWords(await settingsChanged(guild, ["channel"], ctx, core)) };
}

async function set(args: Args, who: PageCaller, ctx: Ctx, core: CountingCore) {
  // No coercion on a page. The command still turns its option into a Number, as it always did.
  const result = await restoreCount(ctx, core, who.guild.id, typeof args.number === "number" ? args.number : NaN, Date.now());
  const words = resultWords(result);
  if (!result.ok) who.refuse(words);
  return { done: words };
}

// Closed, explicitly typed schemas keep the module's typecheck small and list everything the page reads.
const string: JsonSchema = { type: "string" }, integer: JsonSchema = { type: "integer" }, number: JsonSchema = { type: "number" }, boolean: JsonSchema = { type: "boolean" };
const fields = (schema: JsonSchema, names: string): Record<string, JsonSchema> => Object.fromEntries(names.split(" ").map(name => [name, schema]));
const object = (properties: Record<string, JsonSchema>, required = Object.keys(properties)): JsonSchema => ({ type: "object", properties, required, additionalProperties: false });
const oneOf = (...choices: string[]): JsonSchema => ({ type: "string", enum: choices });
const counts = fields(integer, "current best saves people runs");
const flags = fields(boolean, "setup chasing turns resets saves_setting saves_locked react saves_on");
const lines = fields(string, "next_line best_line saves_line people_line record_line saves_hint set_line");
const method = (input: JsonSchema, run: typeof rule) => ({ needs, input, output: object({ done: string }), run });

export const countingUi: ModuleUi<typeof SETTINGS> = {
  data: {
    overview: { needs, run: overview,
      empty: { setup: true, current: 0, best: 0, saves: 0, people: 0, runs: 0, chasing: false, turns: true, resets: true,
        saves_setting: true, saves_locked: false, react: true, saves_on: true,
        next_line: PAGE.nextLine(nextNumber(0)), best_line: PAGE.nobodyYet, saves_line: PAGE.savesLine(SAVES_MAX, SAVE_EVERY),
        people_line: PAGE.peopleLine, record_line: PAGE.recordLine(nextNumber(0)), saves_hint: PAGE.savesHint(SAVE_EVERY, SAVES_MAX), set_line: PAGE.setLine(0, nextNumber(0)) },
      output: object({ ...counts, ...flags, ...lines, ...fields(string, "channel last_line problem_line") }, [...Object.keys(counts), ...Object.keys(flags), ...Object.keys(lines)]) },
    people: { needs, run: people, empty: { rows: [], total: 0 },
      input: object({ page: { type: "integer", minimum: 1, maximum: Math.floor(Number.MAX_SAFE_INTEGER / 25) }, limit: integer, q: string, order: oneOf("counts", "mistakes") }, []),
      output: object({ rows: { type: "array", items: object({ ...fields(string, "id user_id name avatar"), ...fields(integer, "place counts mistakes"), right: number }) }, total: integer }) },
  },
  methods: {
    rule: method(object({ rule: oneOf(...rules), on: boolean }), rule),
    channel: method(object({ counting_channel: string, off: { type: "boolean", enum: [true] } }, []), channel),
    set: method(object({ number: { type: "integer", minimum: 0, maximum: RESTORE_MAX } }), set),
  },
};
