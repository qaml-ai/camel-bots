// Sending turns, one at a time per conversation. While a turn runs (`busy_turn`), what comes for it waits in
// character_pending; when the turn's `agent` event comes, everything that waited goes in one turn, answered together.
// When all 4 of the bot's turns are busy, a channel's message waits too (a `drain` timer, and the next turn that ends,
// try again; after 2 minutes it's dropped with a line), and a DM is asked to send again. Before a send, a conversation
// over FRESH_DAYS old (or FRESH_START_TURNS turns) starts over; at 900 agents the least recently used one is reset.
import type { AgentEvent, AgentSendOptions, Ctx, DecisionState, NoulQuestion } from "camel-bots";
import { errorText, fillTemplate, fitText, timestamp } from "../core/index.ts";
import { DECIDE, FRESH_DAYS, FRESH_START_TURNS, JOIN_IN, PICTURE_CAPS, PICTURES } from "./config.ts";
import { BOT, SAY } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import type { CharacterCore, CharacterSettings } from "./settings.ts";
import {
  DAY, HOUR, MINUTE, addPending, dropPending, findConvo, jsonOf, linesOf, listPending, nextMidnight, oldestWaiting, peopleRows,
  recordTurn, saveConvo, takePicture, utcDay, type Convo, type Pending, type Person,
} from "./store.ts";
import { clean, contentLine, contextLines, linesBefore, saidText, type Flags, type Heard } from "./turn.ts";

export const AGENT = "character";
/** A turn's busy mark older than this counts as free (camel ends a turn after 90 seconds). */
const STALE_MS = 3 * MINUTE;
const REST_KEY = "character:rest";

export type Kind = "reply" | "batch" | "chime" | "starter" | "say" | "welcome";
/** Where a turn's answer streams: as the event's reply (from an agent event, a new message in its channel), or into a channel. */
export type Stream = true | { channel: string };
export type Sent = { result: "sent" | "queued" | "resting" | "refused"; text?: string };

/** A conversation as a turn is sent in it, and how to say a short line there (a reply, or a post in its channel). */
export interface Place { guild: string; convo: Convo; settings: CharacterSettings; tell(text: string): Promise<void> }

export const isBusy = (convo: Convo, now: number) => convo.busy_turn !== null && (convo.busy_at ?? 0) > now - STALE_MS;

/** How a line is said where there is no message to reply to: posted in the conversation's channel. */
export const postIn = (core: CharacterCore, convo: Convo) => async (text: string) => { await core.post({ guild: convo.guild_id, channel: convo.channel_id, purpose: "chat" }, text); };

// The AI allowance used up: it rests until midnight UTC (kv, read only when an AI call is about to happen).

export async function restingUntil(ctx: Ctx, now: number): Promise<number | null> {
  const until = await ctx.kv.get<number>(REST_KEY);
  return typeof until === "number" && until > now ? until : null;
}

export const markRest = (ctx: Ctx, now: number) => ctx.kv.set(REST_KEY, nextMidnight(now));

/** A limit's line once per conversation a day (`limits_told`, written first), else 💤 at most once a minute when `react`. */
export async function limitLine(ctx: Ctx, place: Place, what: string, text: string, react: boolean, now: number): Promise<void> {
  const { convo } = place;
  const told = jsonOf<Record<string, string | number>>(convo.limits_told, {});
  const first = told[what] !== utcDay(now);
  const zzz = !first && react && (convo.last_react_at ?? 0) <= now - MINUTE;
  if (first) convo.limits_told = JSON.stringify({ ...told, [what]: utcDay(now) });
  if (zzz) convo.last_react_at = now;
  await saveConvo(ctx, convo);
  if (first) await place.tell(text);
  else if (zzz) await ctx.discord.react("💤");
}

export const restLine = (ctx: Ctx, place: Place, now: number, until: number, react: boolean) =>
  limitLine(ctx, place, "rest", fillTemplate(CHARACTER.restText, { time: timestamp(until) }), react, now);

/** Answer `heard`: it waits while a turn runs here, else goes in a turn with what waited. `person`: their row, counted. */
export async function answer(ctx: Ctx, core: CharacterCore, place: Place, heard: Heard, stream: Stream, kind: Kind, person?: Person): Promise<Sent> {
  const { guild, convo } = place;
  if (isBusy(convo, heard.at)) {
    await addPending(ctx, guild, convo.key, heard);
    return { result: "queued" };
  }
  return sendTurn(ctx, core, place, { waiting: await listPending(ctx, guild, convo.key), fresh: [heard], stream, kind, known: person ? [person] : [] });
}

interface Turn {
  /** Rows that waited (dropped once sent), then what came now. */
  waiting: Pending[];
  fresh: Heard[];
  stream: Stream | false;
  kind: Kind;
  known?: Person[];
  /** Bot lines after the context (a join-in's ask), and data for its agent event. */
  extra?: string[];
  data?: Record<string, string>;
}

/** Send one turn: the checks for what's undecided, the bot's lines, a fresh start when due; the conversation is busy after. */
export async function sendTurn(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn): Promise<Sent> {
  const { guild, convo, settings } = place;
  const now = Date.now();
  const said = [...turn.waiting.map(row => jsonOf<Heard>(row.heard, { id: null, user: null, text: "", images: [], audio: [], flags: null, at: row.at })), ...turn.fresh];
  if (!(await decideFlags(ctx, guild, settings, said))) return sendFailed(ctx, core, place, turn, "budget", now);
  // A new agent, or one too old: this turn starts the conversation over, so it is told everything again.
  const restart = !convo.has_agent ? "new" : convo.turns >= FRESH_START_TURNS ? `${FRESH_START_TURNS} turns` : now - convo.started_at > FRESH_DAYS * DAY ? `${FRESH_DAYS} days` : "";
  if (restart) convo.told = "{}";
  const speakers = [...new Map(said.flatMap(heard => (heard.user ? [[heard.user.id, heard.user] as const] : []))).values()];
  const known = turn.known ?? [];
  const people = [...known, ...(await peopleRows(ctx, guild, speakers.filter(who => !known.some(row => row.user_id === who.id)).map(who => who.id)))];

  const lines = [contentLine(settings), ...(await contextLines(ctx, convo, settings, people, speakers, now))];
  const ids = new Set(said.flatMap(heard => (heard.id ? [heard.id] : [])));
  // What was said just before, where it didn't see everything (not in DMs or chat channels).
  if (guild && turn.kind === "reply" && !settings.chatChannels.includes(convo.channel_id)) lines.push(...linesBefore(convo, ids, now, true));
  const crisis: string[] = [];
  for (const heard of said) {
    if (!heard.user || !heard.flags) continue;
    const name = clean(heard.user.name, 80);
    if (heard.flags.crisis > DECIDE.crisis) {
      lines.push(fillTemplate(BOT.safety, { name }));
      crisis.push(heard.user.id);
    }
    if (guild && heard.flags.hush > DECIDE.hush) {
      lines.push(fillTemplate(BOT.hush, { name }));
      convo.hush_until = now + DAY;
    }
    if (PICTURES && settings.pictures && heard.flags.picture > DECIDE.picture && !(await takePicture(ctx, guild, heard.user.id, now, PICTURE_CAPS))) {
      lines.push(fillTemplate(BOT.noPictures, { name }));
    }
  }
  const text = [...lines, ...(turn.extra ?? []), saidText(said)].filter(Boolean).join("\n");
  const last = said.filter(heard => heard.user).pop()?.user;
  const images = said.flatMap(heard => heard.images).slice(0, 4), audio = said.flatMap(heard => heard.audio).slice(0, 5);
  const options: AgentSendOptions = {
    ...(turn.stream ? { stream: turn.stream } : {}), ...(last ? { user: last } : {}),
    ...(images.length ? { images } : {}), ...(audio.length ? { audio } : {}),
    data: { kind: turn.kind, guild, to: speakers.map(who => who.id).join(","), ...(crisis.length ? { crisis: crisis.join(",") } : {}), ...turn.data },
  };
  const agent = ctx.agent(convo.key, AGENT);
  let started: { turn: string };
  try {
    if (restart === "new") await makeRoom(ctx, core);
    else if (restart) {
      await agent.reset();
      core.log(`started ${convo.key} over (${restart})`);
    }
    started = await agent.send(text, options);
  } catch (error) {
    return sendFailed(ctx, core, place, turn, sendError(error), now, error);
  }
  Object.assign(convo, {
    busy_turn: started.turn, busy_at: now, has_agent: 1, used_at: now, turns: restart ? 1 : convo.turns + 1,
    started_at: restart ? now : convo.started_at, seen_id: [...ids].pop() ?? convo.seen_id,
    last_addressed_at: speakers.length ? now : convo.last_addressed_at,
  });
  await saveConvo(ctx, convo);
  if (turn.waiting.length) await dropPending(ctx, guild, convo.key, turn.waiting[turn.waiting.length - 1]!.id);
  await recordTurn(ctx, guild, started.turn, convo.key, speakers);
  return { result: "sent" };
}

/** Why a send failed, by camel's words (its errors have no code yet: README.md, "Platform gaps"). */
function sendError(error: unknown): "budget" | "turns" | "refused" | "failed" {
  const said = errorText(error);
  if (/budget/i.test(said)) return "budget";
  if (/turns running/i.test(said)) return "turns";
  return /isn't added|can't (post|see|send)|permission|no channel to stream/i.test(said) ? "refused" : "failed";
}

async function sendFailed(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn, why: ReturnType<typeof sendError>, now: number, error?: unknown): Promise<Sent> {
  const { guild, convo } = place;
  const chime = turn.kind === "chime";
  if (why === "turns" && guild && !chime && (turn.waiting[0]?.at ?? now) > now - 2 * MINUTE) {
    // All of the bot's turns are busy: a channel's messages wait (the drain timer and the next turn's end try again).
    for (const heard of turn.fresh) await addPending(ctx, guild, convo.key, heard);
    await core.timers.set({ guild, kind: "drain", key: convo.key, when: 15_000, sooner: true });
    return { result: "queued" };
  }
  if (turn.waiting.length) await dropPending(ctx, guild, convo.key, turn.waiting[turn.waiting.length - 1]!.id);
  if (why === "budget") {
    await markRest(ctx, now);
    if (!chime) await restLine(ctx, place, now, nextMidnight(now), false);
    return { result: "resting" };
  }
  if (chime) return { result: "refused" };
  if (why === "refused") return { result: "refused", text: errorText(error) };
  // Waited 2 minutes for room, a DM that can't wait, or camel's AI failing as the turn starts.
  const line = why === "turns" ? (guild ? SAY.lostTrack : SAY.dmBusy) : SAY.cantThink;
  if (why === "failed") {
    console.warn(`[character] couldn't start a turn in ${convo.key}: ${errorText(error)}`);
    const told = jsonOf<Record<string, string | number>>(convo.limits_told, {});
    if (Number(told.think ?? 0) > now - 10 * MINUTE) return { result: "refused", text: line };
    convo.limits_told = JSON.stringify({ ...told, think: now });
    await saveConvo(ctx, convo);
  }
  await place.tell(line);
  return { result: "refused", text: line };
}

/** A new agent is about to start: at 900, the least recently used one is reset first (a bot has 1,000 at most). */
async function makeRoom(ctx: Ctx, core: CharacterCore): Promise<void> {
  const [oldest] = await ctx.sql.query<{ guild_id: string; key: string }>(
    "select guild_id, key from character_convos where has_agent = 1 and (select count(*) from character_convos where has_agent = 1) >= 900 order by used_at limit 1");
  if (!oldest) return;
  await ctx.sql.exec("update character_convos set has_agent = 0 where guild_id = ? and key = ?", oldest.guild_id, oldest.key);
  await ctx.agent(oldest.key, AGENT).reset();
  core.log(`made room for a new conversation: reset ${oldest.key}, the least recently used`);
}

// The safety, picture and hush checks (ctx.decide): asked when a turn is sent, all of a batch's in one call.

export const CHECKS = {
  crisis: { type: "noul", instructions: "The writer says they may hurt or kill themselves, are in danger, or are being hurt by someone, in any language. Jokes, exaggeration (\"this homework is killing me\", \"lol kms\") and things happening to story characters are not." },
  picture: { type: "noul", instructions: "The message asks the character to make, draw, show or send a picture or image." },
  hush: { type: "noul", instructions: "The message asks the character to be quiet, stop joining in, stop talking or go away, or complains that it talks too much." },
} as const;

/** The checks to ask in a place: pictures only where they're on, hush only in servers. */
export function checksFor(guild: string, settings: CharacterSettings): Record<string, NoulQuestion> {
  return { crisis: CHECKS.crisis, ...(PICTURES && settings.pictures ? { picture: CHECKS.picture } : {}), ...(guild ? { hush: CHECKS.hush } : {}) };
}

/** Yes-or-no answers by question: the probability each is true. */
export type Nouls = Record<string, number>;
const noulsOf = (answers: Record<string, { noul: number }>): Nouls => Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.noul]));

export async function nouls(ctx: Ctx, state: DecisionState, questions: Record<string, NoulQuestion>): Promise<Nouls> {
  return noulsOf((await ctx.decide({ state, questions })).answers);
}

export const flagsOf = (answers: Nouls): Flags => ({ crisis: answers.crisis ?? 0, picture: answers.picture ?? 0, hush: answers.hush ?? 0 });

/** Ask the checks for what is undecided. False when the AI allowance ran out (then it rests). A failure counts as "no". */
async function decideFlags(ctx: Ctx, guild: string, settings: CharacterSettings, said: Heard[]): Promise<boolean> {
  const open = said.filter(heard => heard.user && !heard.flags);
  if (!open.length) return true;
  const questions = checksFor(guild, settings);
  const items = open.map(heard => ({ state: { from: heard.user!.name, text: clean(heard.text, 2000) }, questions }));
  try {
    const answers = items.length === 1 ? [await nouls(ctx, items[0]!.state, questions)]
      : (await ctx.decide({ items })).results.map(result => noulsOf(result.answers ?? {}));
    open.forEach((heard, index) => { heard.flags = flagsOf(answers[index] ?? {}); });
  } catch (error) {
    if (/budget/i.test(errorText(error))) return false;
    console.warn(`[character] the checks failed, answered without them: ${errorText(error)}`);
    for (const heard of open) heard.flags = flagsOf({});
  }
  return true;
}

// The `agent` event: a turn ended. Note what it answered (for follow-ups), post a join-in or the crisis line, free the
// conversation, then send what waited there, and the conversation that waited longest for room.

export async function turnEnded(event: AgentEvent, ctx: Ctx, core: CharacterCore): Promise<void> {
  const data = event.data;
  const convo = await findConvo(ctx, data.guild ?? event.guild ?? "", event.agent.key);
  if (!convo) return;
  const now = Date.now();
  if (convo.busy_turn === event.turn) Object.assign(convo, { busy_turn: null, busy_at: null });
  if (event.phase === "done") {
    if (data.kind === "chime") await postJoinIn(core, convo, event, now);
    else if (data.to && event.text) Object.assign(convo, { last_reply: fitText(event.text, 300), last_reply_at: now, last_reply_to: JSON.stringify(data.to.split(",")) });
    if (data.crisis) await crisisLine(core, convo, data.crisis.split(","));
  } else if (event.error?.code === "budget") await markRest(ctx, now);
  else core.log(`a turn in ${convo.key} ended with ${event.error?.code}: ${event.error?.message}`);
  await saveConvo(ctx, convo);
  if (!isBusy(convo, now)) await sendWaiting(ctx, core, convo, event.channel === convo.channel_id ? true : { channel: convo.channel_id });
  const other = await oldestWaiting(ctx, convo.key, now - STALE_MS);
  if (other) await drain(ctx, core, other.guild_id, other.key);
}

/** A conversation's waiting messages as one turn (from an agent event, or the drain timer). */
async function sendWaiting(ctx: Ctx, core: CharacterCore, convo: Convo, stream: Stream): Promise<void> {
  const waiting = await listPending(ctx, convo.guild_id, convo.key);
  if (!waiting.length) return;
  const place: Place = { guild: convo.guild_id, convo, settings: await core.settings(convo.guild_id), tell: postIn(core, convo) };
  const until = await restingUntil(ctx, Date.now());
  if (!until) await sendTurn(ctx, core, place, { waiting, fresh: [], stream, kind: "batch" });
  else {
    await dropPending(ctx, convo.guild_id, convo.key);
    await restLine(ctx, place, Date.now(), until, false);
  }
}

/** The drain timer (and the next turn's end elsewhere): a channel's messages that waited for room. */
export async function drain(ctx: Ctx, core: CharacterCore, guild: string, key: string): Promise<void> {
  const convo = await findConvo(ctx, guild, key);
  if (convo && !isBusy(convo, Date.now())) await sendWaiting(ctx, core, convo, { channel: convo.channel_id });
}

/** A join-in's answer: posted unless it said (skip), or came too late (45 s after the message, or 3 newer lines). */
async function postJoinIn(core: CharacterCore, convo: Convo, event: AgentEvent, now: number): Promise<void> {
  const text = event.text.trim();
  const after = BigInt(event.data.after ?? 0);
  const late = now - Number(event.data.at ?? 0) > JOIN_IN.lateSeconds * 1000 || linesOf(convo).filter(([id]) => BigInt(id) > after).length > JOIN_IN.lateLines;
  if (!text || /^\(?skip\)?[.!]?$/i.test(text) || late) {
    convo.chime_answered = 1;
    return;
  }
  const posted = await core.post({ guild: convo.guild_id, channel: convo.channel_id, purpose: "join-in" }, harmless(text));
  // It can't post there (no Send Messages, a deleted channel): no join-ins there for the longest gap.
  if (!posted.ok && posted.problem !== "busy") convo.chime_gap = JOIN_IN.maxGapMinutes;
}

/** The helpline line after an answer that stepped out of character, once per person an hour, where the answer went. */
async function crisisLine(core: CharacterCore, convo: Convo, people: string[]): Promise<void> {
  let due = false;
  for (const user of people) if ((await core.cooldown(convo.guild_id, user, "crisis", HOUR)) === 0) due = true;
  if (!due) return;
  await postIn(core, convo)(SAY.crisis);
  core.log("crisis line sent");
}

/** Text that pings nobody: user, role and channel mentions, @everyone and @here broken with a zero-width space. */
export const harmless = (text: string) => text.replace(/<@/g, "<@​").replace(/@(everyone|here)/g, "@​$1");
