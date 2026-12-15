// keep_score: a voice game's scoreboard, one game a server at a time (voice_game, its scores as JSON). The voice hosts
// the game in talk; this keeps the points, reads them back as one spoken line ("Ana 3, Ben 2"), and at the end posts
// the final scores as a card where the game was started (the call's chat, or the text chat).
import type { Ctx, LayoutMessage, ToolCall } from "camel-bots";
import { card, COLORS, escapeMarkdown, fitText } from "../core/index.ts";
import { callIn, postInCall, whyNotInCall } from "./calls.ts";
import { SCORES, TOOL } from "./copy.ts";
import { fromCall, nameKey } from "./people.ts";

type Score = { name: string; points: number };

const MAX_PLAYERS = 25;
const named = (value: unknown) => (typeof value === "string" ? fitText(value.trim(), 40) : "");
/** Most points first. */
const ranked = (scores: Score[]) => [...scores].sort((a, b) => b.points - a.points);
/** As the voice says them: "Ana 3, Ben 2". */
const spoken = (scores: Score[]) => ranked(scores).map(score => `${score.name} ${score.points}`).join(", ");

export const KEEP_SCORE_INPUT = {
  type: "object", required: ["action"],
  properties: {
    action: { type: "string", enum: ["start", "point", "scores", "end"], description: "start a game, give or take points, read the scores, or end it" },
    game: { type: "string", description: "The game's name (start)" },
    players: { type: "array", items: { type: "string" }, description: "Players' names (start)" },
    player: { type: "string", description: "Who gets the points (point)" },
    points: { type: "integer", minimum: -10, maximum: 10, description: "Points to give, or take when negative (1 by default)" },
  },
} as const;

export async function keepScore(args: Record<string, unknown>, guild: string, ctx: Ctx, call: ToolCall): Promise<unknown> {
  const now = Date.now();
  // The call's game is the call's: from a text chat, only someone in the call changes it (anyone may read the scores).
  if (args.action !== "scores") {
    const why = await whyNotInCall(ctx, guild, call);
    if (why) return { error: why };
  }
  if (args.action === "start") {
    const channel = fromCall(call) || !call.channel ? (await callIn(ctx, guild))?.channel : call.channel;
    if (!channel) return { error: TOOL.noCall };
    const players = (Array.isArray(args.players) ? args.players : []).map(named).filter(Boolean).slice(0, MAX_PLAYERS);
    const game = (typeof args.game === "string" && fitText(args.game.trim(), 60)) || "Game";
    const scores = players.map(name => ({ name, points: 0 }));
    await ctx.sql.exec("insert into voice_game (guild_id, name, channel_id, started_at, scores) values (?, ?, ?, ?, ?) on conflict (guild_id) do update set name = excluded.name, channel_id = excluded.channel_id, started_at = excluded.started_at, scores = excluded.scores", guild, game, channel, now, JSON.stringify(scores));
    return { started: game, scores: spoken(scores) };
  }
  const [game] = await ctx.sql.query<{ name: string; channel_id: string; started_at: number; scores: string }>("select * from voice_game where guild_id = ?", guild);
  if (!game) return { error: TOOL.noGame };
  const scores = JSON.parse(game.scores) as Score[];
  if (args.action === "point") {
    const name = named(args.player);
    if (!name) return { error: TOOL.needPlayer };
    let player = scores.find(score => nameKey(score.name) === nameKey(name));
    if (!player && scores.length < MAX_PLAYERS) scores.push(player = { name, points: 0 });
    if (player) player.points += Number.isInteger(args.points) ? Math.max(-10, Math.min(10, args.points as number)) : 1;
    await ctx.sql.exec("update voice_game set scores = ? where guild_id = ?", JSON.stringify(scores), guild);
  }
  if (args.action !== "end") return { game: game.name, scores: spoken(scores) };
  await ctx.sql.exec("delete from voice_game where guild_id = ?", guild);
  const board = scoreboard(game.name, ranked(scores), game.channel_id, game.started_at, now);
  // Only a voice channel's chat can wait for the call's next speech: a text channel's would wait for nothing.
  const waits = (await callIn(ctx, guild))?.channel === game.channel_id;
  return { ended: game.name, scores: spoken(scores), posted: await postInCall(ctx, guild, game.channel_id, board, waits ? "tool" : "text") };
}

/** The final scores, most first: medals for the first three who scored, the winner (or a tie), when and where it was played. */
export function scoreboard(game: string, scores: Score[], channel: string, start: number, end: number): LayoutMessage {
  const top = scores[0]?.points ?? 0;
  const winners = scores.filter(score => score.points === top).map(score => escapeMarkdown(score.name));
  return card({
    title: SCORES.title(escapeMarkdown(game.charAt(0).toUpperCase() + game.slice(1))), color: COLORS.warn, footer: SCORES.footer(channel, start, end),
    text: [scores.map((score, index) => `${(score.points > 0 && SCORES.medals[index]) || `${index + 1}.`} **${escapeMarkdown(score.name)}** ${score.points}`).join("\n"), top > 0 ? SCORES.wins(winners) : SCORES.noPoints],
  });
}
