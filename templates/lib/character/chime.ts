// Joining in: now and then it adds a line to a lively conversation nobody asked it into. Rare by design: only where
// someone talked to it in the last day, at most once per channel per gap (doubled after each join-in nobody answered),
// a few a day per server, never in a chat channel (it answers everyone there), a quieted or hushed channel, or during
// a raid. The free checks come first; the server's count is the one query, and ctx.decide last. The turn doesn't
// stream: its agent event posts the answer, unless it said (skip) or came too late (converse.ts, postJoinIn).
import type { Ctx, MessageEvent } from "camel-bots";
import { JOIN_IN } from "./config.ts";
import { BOT } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import type { CharacterCore } from "./settings.ts";
import { HOUR, MINUTE, countServer, dailyCap, linesOf, utcDay, type Convo } from "./store.ts";
import { nouls, restingUntil, sendTurn, turnRunning, type Place } from "./converse.ts";
import { linesBefore } from "./turn.ts";

const QUESTIONS = {
  join: { type: "noul", instructions: "The character could add something the people here would enjoy right now (a reply to what was just said that fits who the character is, a joke, a useful fact), and it wouldn't feel like an interruption." },
  sensitive: { type: "noul", instructions: "The conversation is an argument, someone sharing something sad or private, or a topic where a joking character joining in would be unwelcome." },
} as const;

/** Minutes until it may join in here again: the setting's gap, doubled after each join-in nobody answered. */
export function chimeGap(convo: Convo, base: number): number {
  if (convo.chime_answered || convo.chime_at === null) return base;
  return Math.min(Math.max(convo.chime_gap ?? base, base) * 2, JOIN_IN.maxGapMinutes);
}

/** One message in JOIN_IN.oneIn goes on to the AI check, by its id (so it doesn't always come in at the same moment). */
export function rollPasses(messageId: string): boolean {
  let hash = 0;
  for (const char of messageId) hash = (hash * 31 + char.charCodeAt(0)) % 1_000_003;
  return hash % JOIN_IN.oneIn === 0;
}

/** At least a few messages from a few people in the last minutes, and this one not just "lol". */
function lively(convo: Convo, text: string, now: number): boolean {
  const recent = linesOf(convo).filter(([, , , at]) => at > now - JOIN_IN.lively.minutes * MINUTE);
  return text.trim().length >= JOIN_IN.lively.length && recent.length >= JOIN_IN.lively.messages && new Set(recent.map(([, name]) => name)).size >= JOIN_IN.lively.people;
}

export async function joinIn(event: MessageEvent, ctx: Ctx, core: CharacterCore, place: Place, now: number): Promise<void> {
  const { guild, convo, settings } = place;
  if (settings.joinIn === "off" || settings.chatChannels.includes(convo.channel_id)) return;
  const rule = JOIN_IN[settings.joinIn];
  if ((convo.quiet_until ?? 0) > now || (convo.hush_until ?? 0) > now || turnRunning(convo, now)) return;
  if ((convo.last_addressed_at ?? 0) < now - JOIN_IN.addressedHours * HOUR) return;
  // Not right after its own turn here: it just spoke.
  if (convo.has_agent && convo.used_at > now - JOIN_IN.answeredMinutes * MINUTE) return;
  const gap = chimeGap(convo, rule.gapMinutes);
  if (convo.chime_at !== null && convo.chime_at > now - gap * MINUTE) return;
  if (!lively(convo, event.message.content, now) || !rollPasses(event.message.id)) return;
  if (await core.raid.get(guild)) return;
  // The day's join-ins, and Replies a day: a server that used its replies hears no join-ins either.
  const [today] = await ctx.sql.query<{ chimes: number; replies: number }>("select chimes, replies from character_servers where guild_id = ? and day = ?", guild, utcDay(now));
  if ((today?.chimes ?? 0) >= rule.perDay || (today?.replies ?? 0) >= dailyCap(ctx, settings) || (await restingUntil(ctx, now))) return;

  const lines = linesOf(convo).filter(([, , , at]) => at > now - 15 * MINUTE).map(([, name, text]) => `${name}: ${text}`);
  const answers = await nouls(ctx, { character: CHARACTER.oneLine, lines }, QUESTIONS).catch(() => null);
  if (!answers || (answers.join ?? 0) <= rule.join || (answers.sensitive ?? 1) >= JOIN_IN.sensitiveBelow) return;

  Object.assign(convo, { chime_at: now, chime_gap: gap, chime_answered: 0 });
  const sent = await sendTurn(ctx, core, place, {
    waiting: [], fresh: [], stream: false, kind: "chime", extra: [...linesBefore(convo, new Set(), now, false), BOT.chime],
    data: { at: String(now), after: event.message.id },
  });
  if (sent.result === "sent") await countServer(ctx, guild, now, 1, 1);
}
