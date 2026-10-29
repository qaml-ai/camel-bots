// The game status post: players now, visits, favourites and today's peak (in the server's time zone), edited every
// GAME_EVERY by a core timer, only when a number changed. /… game shows the same card privately. ER:LC's own place
// is refused: a server's ER:LC private server is rp-community's erlc module. Visit milestones would go in `gameTimer`.
import type { Ctx, LayoutMessage, RobloxGame } from "camel-bots";
import { card, errorText, escapeMarkdown, formatNumber, localDate, privately, timestamp, zonedParts, type Timer } from "../core/index.ts";
import { ERLC_PLACE, GAME_EVERY, TEXT } from "./config.ts";
import type { RobloxCore } from "./settings.ts";
import { getServer, updateServer, type Server } from "./store.ts";
import { isRobloxBusy } from "./reads.ts";

/** The game's timer: one per server. */
export const GAME_TIMER = { kind: "game", key: "status" } as const;

/** A game from what someone typed: a roblox.com/games link (a place), a place id, or a universe id. */
async function findGame(ctx: Ctx, typed: string): Promise<{ game: RobloxGame | null; asked: number }> {
  const place = /roblox\.com\/games\/(\d+)|placeId=(\d+)/i.exec(typed);
  if (place) {
    const id = Number(place[1] ?? place[2]);
    return { game: await ctx.roblox.game(id, { place: true }), asked: id };
  }
  const number = /^\s*(\d+)\s*$/.exec(typed) ?? /experiences\/(\d+)/i.exec(typed);
  if (!number) return { game: null, asked: 0 };
  const id = Number(number[1]);
  return { game: (await ctx.roblox.game(id, { place: true })) ?? (await ctx.roblox.game(id)), asked: id };
}

/** Pick the game (setup's Game page, or the Game setting): what to tell staff when it can't be used, else null. */
export async function pickGame(ctx: Ctx, core: RobloxCore, guild: string, typed: string): Promise<string | null> {
  let found: { game: RobloxGame | null; asked: number };
  try { found = await findGame(ctx, typed); } catch (error) {
    if (isRobloxBusy(error)) return TEXT.busy;
    throw error;
  }
  if (found.asked === ERLC_PLACE || found.game?.rootPlaceId === ERLC_PLACE) return TEXT.gameErlc;
  if (!found.game) return TEXT.gameNotFound;
  const { game } = found;
  await updateServer(ctx, guild, { game_universe: game.id, game_place: game.rootPlaceId, game_name: game.name, game_message: "", game_shown: "", game_peak: 0, game_peak_day: "" });
  await core.setSetting(guild, "game", typed.trim().slice(0, 120));
  return null;
}

/** The status card. */
export function gameCard(game: RobloxGame, server: Pick<Server, "game_peak" | "game_peak_at">, zone: string, ephemeral = false): LayoutMessage {
  const lines = [TEXT.playing(formatNumber(game.playing)), TEXT.visits(formatNumber(game.visits), formatNumber(game.favorites))];
  if (server.game_peak > 0) {
    const at = zonedParts(server.game_peak_at, zone);
    const time = `${(at.hour % 12) || 12}:${String(at.minute).padStart(2, "0")} ${at.hour < 12 ? "AM" : "PM"}`;
    lines.push(TEXT.peak(formatNumber(server.game_peak), time));
  }
  const updated = Date.parse(game.updated);
  lines.push(TEXT.gameUpdated(timestamp(Date.now()), updated ? timestamp(updated) : "a while ago"));
  return card({
    title: `🎮 ${escapeMarkdown(game.name)}`, text: lines, ...(ephemeral ? { ephemeral } : {}),
    rows: [{ type: "row", components: [{ type: "button", label: `▶️ ${TEXT.play}`, style: "link", url: `https://www.roblox.com/games/${game.rootPlaceId}` }] }],
  });
}

/** Today's peak, reset at local midnight: the server row's peak fields after `playing`. */
function peakAfter(server: Server, playing: number, zone: string, now: number): Pick<Server, "game_peak" | "game_peak_at" | "game_peak_day"> {
  const today = localDate(now, zone);
  const before = server.game_peak_day === today ? server.game_peak : -1;
  if (playing <= before) return { game_peak: server.game_peak, game_peak_at: server.game_peak_at, game_peak_day: today };
  return { game_peak: playing, game_peak_at: now, game_peak_day: today };
}

/** /… game: the card, privately, or that no game is set. */
export async function gameCommand(ctx: Ctx, core: RobloxCore, guild: string): Promise<void> {
  const server = await getServer(ctx, guild);
  if (!server.game_universe) return void await ctx.reply(privately(TEXT.gameNone));
  try {
    const game = await ctx.roblox.game(server.game_universe);
    if (!game) return void await ctx.reply(privately(TEXT.gameNone));
    await ctx.reply(gameCard(game, server, await core.timezone(guild), true));
  } catch (error) {
    if (!isRobloxBusy(error)) throw error;
    await ctx.reply(privately(TEXT.busy));
  }
}

/** Post the status card in the Game status channel (a new post), and keep it updated. */
export async function postGame(ctx: Ctx, core: RobloxCore, guild: string): Promise<void> {
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  if (!server.game_universe || !settings.gameChannel) return;
  const game = await ctx.roblox.game(server.game_universe).catch(() => null);
  if (!game) return;
  const zone = await core.timezone(guild);
  const peak = peakAfter(server, game.playing, zone, Date.now());
  const posted = await core.post({ guild, channel: settings.gameChannel, purpose: "game" }, gameCard(game, { ...server, ...peak }, zone));
  await updateServer(ctx, guild, { ...peak, game_message: posted.ok ? posted.id : "", game_shown: shown(game, peak.game_peak) });
  if (posted.ok) {
    await core.problem(guild, "roblox-game", null);
    await core.timers.set({ guild, ...GAME_TIMER, when: GAME_EVERY });
  }
}

const shown = (game: RobloxGame, peak: number) => [game.playing, game.visits, game.favorites, game.updated, peak].join("|");

/** Every GAME_EVERY: read the game (cached by camel), and edit the post when a number changed. */
export async function gameTimer(timer: Timer, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = timer.guild;
  const settings = await core.settings(guild);
  const server = await getServer(ctx, guild);
  if (!server.game_universe || !server.game_message || !settings.gameChannel) return;
  // Set again first: a busy read or a refused edit below doesn't stop the next one.
  await core.timers.set({ guild, ...GAME_TIMER, when: GAME_EVERY });
  let game: RobloxGame | null;
  try { game = await ctx.roblox.game(server.game_universe); } catch (error) {
    if (isRobloxBusy(error)) return;
    throw error;
  }
  if (!game) return;
  const zone = await core.timezone(guild);
  const peak = peakAfter(server, game.playing, zone, timer.due);
  const now = shown(game, peak.game_peak);
  if (now === server.game_shown) return;
  try {
    await ctx.discord.edit(server.game_message, gameCard(game, { ...server, ...peak }, zone), settings.gameChannel);
    await updateServer(ctx, guild, { ...peak, game_shown: now });
  } catch (error) {
    const said = errorText(error);
    if (/slow down|rate.?limit|try it again later/i.test(said)) return;
    // Deleted, or the bot can't see it any more: Post it again, on setup's Game page.
    core.log(`couldn't edit the game status post: ${said}`);
    await updateServer(ctx, guild, { game_message: "" });
    await core.problem(guild, "roblox-game", TEXT.problemGame);
    await core.timers.cancel({ guild, ...GAME_TIMER });
  }
}
