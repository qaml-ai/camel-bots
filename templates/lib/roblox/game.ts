// The game status post: players now, visits, favourites and today's peak (in the server's time zone), edited every
// GAME_EVERY by a core timer, only when a number changed. /… game shows the same card privately. ER:LC's own place
// is refused: a server's ER:LC private server is rp-community's erlc module. Visit milestones would go in `gameTimer`.
import type { Ctx, LayoutMessage, RobloxGame } from "camel-bots";
import { card, errorText, escapeMarkdown, formatNumber, isBusy, localDate, privately, timestamp, zonedParts, type Timer } from "../core/index.ts";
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

/** Check before saving settings: a refused game must not change a post or a setting. */
export async function gameProblem(ctx: Ctx, typed: string): Promise<null | "erlc" | "notFound" | "busy"> {
  try {
    const found = await findGame(ctx, typed);
    if (found.asked === ERLC_PLACE || found.game?.rootPlaceId === ERLC_PLACE) return "erlc";
    return found.game ? null : "notFound";
  } catch (error) {
    if (isRobloxBusy(error)) return "busy";
    throw error;
  }
}

/**
 * The Game setting emptied: the server forgets its game, so a later channel change posts nothing, and the status post
 * stops updating (it stays where it is, as staff left it).
 */
export async function clearGame(ctx: Ctx, core: RobloxCore, guild: string): Promise<void> {
  await updateServer(ctx, guild, { game_universe: 0, game_place: 0, game_name: "", game_message: "", game_shown: "", game_peak: 0, game_peak_at: 0, game_peak_day: "" });
  await core.timers.cancel({ guild, ...GAME_TIMER });
  await core.problem(guild, "roblox-game", null);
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

/**
 * The game now (camel keeps a game's numbers a minute), today's peak after it, and its card: "busy" when Roblox is,
 * null when the game is gone. `shown` is what the post shows, to edit it only when a number changed.
 */
async function status(ctx: Ctx, core: RobloxCore, guild: string, server: Server, at: number, ephemeral = false) {
  let game: RobloxGame | null;
  try { game = await ctx.roblox.game(server.game_universe); } catch (error) {
    if (isRobloxBusy(error)) return "busy";
    throw error;
  }
  if (!game) return null;
  const zone = await core.timezone(guild);
  const peak = peakAfter(server, game.playing, zone, at);
  return { peak, shown: [game.playing, game.visits, game.favorites, game.updated, peak.game_peak].join("|"), card: gameCard(game, { ...server, ...peak }, zone, ephemeral) };
}

/** /… game: the card, privately, or that no game is set. */
export async function gameCommand(ctx: Ctx, core: RobloxCore, guild: string): Promise<void> {
  const server = await getServer(ctx, guild);
  const now = server.game_universe ? await status(ctx, core, guild, server, Date.now(), true) : null;
  await ctx.reply(now === "busy" ? privately(TEXT.busy) : now ? now.card : privately(TEXT.gameNone));
}

/** Post the status card in the Game status channel (a new post), and keep it updated. */
export async function postGame(ctx: Ctx, core: RobloxCore, guild: string): Promise<void> {
  const channel = (await core.settings(guild)).gameChannel;
  const server = await getServer(ctx, guild);
  const now = server.game_universe && channel ? await status(ctx, core, guild, server, Date.now()) : null;
  if (!now || now === "busy") return;
  const posted = await core.post({ guild, channel, purpose: "game" }, now.card);
  await updateServer(ctx, guild, { ...now.peak, ...(posted.ok ? { game_message: posted.id, game_shown: now.shown } : {}) });
  // "busy" is no refusal: an old post stays. Anything else means the channel or message is gone.
  if (!posted.ok) {
    if (posted.problem !== "busy") await updateServer(ctx, guild, { game_message: "", game_shown: "" });
    return;
  }
  await core.problem(guild, "roblox-game", null);
  await core.timers.set({ guild, ...GAME_TIMER, when: GAME_EVERY });
}

/** Every GAME_EVERY: read the game, and edit the post when a number changed. */
export async function gameTimer(timer: Timer, ctx: Ctx, core: RobloxCore): Promise<void> {
  const guild = timer.guild;
  const channel = (await core.settings(guild)).gameChannel;
  const server = await getServer(ctx, guild);
  if (!server.game_universe || !server.game_message || !channel) return;
  // Set again first: a busy read or a refused edit below doesn't stop the next one.
  await core.timers.set({ guild, ...GAME_TIMER, when: GAME_EVERY });
  const now = await status(ctx, core, guild, server, timer.due);
  if (!now || now === "busy" || now.shown === server.game_shown) return;
  try {
    const { ephemeral: _, ...card } = now.card;
    await ctx.discord.edit(server.game_message, card, channel);
    await updateServer(ctx, guild, { ...now.peak, game_shown: now.shown });
  } catch (error) {
    const said = errorText(error);
    if (isBusy(error)) return;
    // Deleted, or the bot can't see it any more: Post it again, on setup's Game page.
    core.log(`couldn't edit the game status post: ${said}`);
    await updateServer(ctx, guild, { game_message: "" });
    await core.problem(guild, "roblox-game", TEXT.problemGame);
    await core.timers.cancel({ guild, ...GAME_TIMER });
  }
}
