// Sending turns, one at a time per conversation. While a turn runs (`busy_turn`), what comes for it waits in
// character_pending; when the turn's `agent` event comes, everything that waited goes in one turn, answered together.
// When all 4 of the bot's turns are busy, a channel's message waits too (a `drain` timer, and the next turn that ends,
// try again; after 2 minutes it's dropped with a line), and a DM is asked to send again. Before a send, a conversation
// over FRESH_DAYS old (or FRESH_START_TURNS turns) starts over; at 900 agents the least recently used one is reset.
import type { AgentEvent, AgentSendOptions, Attachment, Ctx, DecisionState, NoulQuestion } from "camel-bots";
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
const AGENTS_BEFORE_RESET = 900;
const REST_KEY = "character:rest";

export type Kind = "reply" | "batch" | "chime" | "starter" | "say" | "welcome";
/** Where a turn's answer streams: as the event's reply (or, from an agent event, a new message in its channel), or into a channel. */
export type Stream = true | { channel: string };
export type Sent = { result: "sent" | "queued" | "resting" | "refused"; text?: string };

/** A conversation as a turn is sent in it, and how to say a short line there (a reply, or a post in its channel). */
export interface Place { guild: string; convo: Convo; settings: CharacterSettings; tell(text: string): Promise<void> }

export const isBusy = (convo: Convo, now: number) => convo.busy_turn !== null && (convo.busy_at ?? 0) > now - STALE_MS;

/** A line posted in the conversation's channel (not a reply): for agent events, timers and say(). */
export function postIn(core: CharacterCore, guild: string, channel: string, purpose = "chat") {
  return async (text: string) => { await core.post({ guild, channel, purpose }, text); };
}

// The AI allowance: when it is used up, it rests until midnight UTC (kv, read only when an AI call is about to happen).

export async function restingUntil(ctx: Ctx, now: number): Promise<number | null> {
  const until = await ctx.kv.get<number>(REST_KEY);
  return typeof until === "number" && until > now ? until : null;
}

export async function markRest(ctx: Ctx, now: number): Promise<void> {
  await ctx.kv.set(REST_KEY, nextMidnight(now));
}

/** A limit line once per conversation per UTC day (`limits_told`); false when it went out already. */
export function firstToday(convo: Convo, what: string, now: number): boolean {
  const told = jsonOf<Record<string, string | number>>(convo.limits_told, {});
  if (told[what] === utcDay(now)) return false;
  convo.limits_told = JSON.stringify({ ...told, [what]: utcDay(now) });
  return true;
}

/** Resting: the rest line once per conversation a day, then 💤 at most once a minute (addressed messages only). */
export async function restLine(ctx: Ctx, place: Place, now: number, until: number, react: boolean): Promise<void> {
  await limitLine(ctx, place, "rest", fillTemplate(CHARACTER.restText, { time: timestamp(until) }), react, now);
}

/** A limit's line once per conversation a day (written down first), then 💤 at most once a minute when `react`. */
export async function limitLine(ctx: Ctx, place: Place, what: string, text: string, react: boolean, now: number): Promise<void> {
  const { convo } = place;
  const first = firstToday(convo, what, now);
  const zzz = !first && react && (convo.last_react_at ?? 0) <= now - MINUTE;
  if (zzz) convo.last_react_at = now;
  await saveConvo(ctx, convo);
  if (first) await place.tell(text);
  else if (zzz) await ctx.discord.react("💤");
}

/**
 * Answer `heard` in its conversation: it waits when a turn is running there, else goes in a turn with whatever waited.
 * `person`: the speaker's row, when the caller counted them already.
 */
export async function answer(ctx: Ctx, core: CharacterCore, place: Place, heard: Heard, stream: Stream, kind: Kind, person?: Person): Promise<Sent> {
  if (isBusy(place.convo, heard.at)) {
    await addPending(ctx, place.guild, place.convo.key, toPending(heard));
    return { result: "queued" };
  }
  const waiting = await listPending(ctx, place.guild, place.convo.key);
  return sendTurn(ctx, core, place, { waiting, fresh: [heard], stream, kind, ...(person ? { known: [person] } : {}) });
}

interface Turn {
  /** Rows that waited (dropped once sent), then what came now. */
  waiting: Pending[];
  fresh: Heard[];
  stream: Stream | false;
  kind: Kind;
  known?: Person[];
  /** Bot lines after the context (a join-in's ask). */
  extra?: string[];
  data?: Record<string, string>;
}

/** Send one turn: decide what's undecided, add the bot's lines, start fresh if due, and mark the conversation busy. */
export async function sendTurn(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn): Promise<Sent> {
  const { guild, convo, settings } = place;
  const now = Date.now();
  const said = [...turn.waiting.map(fromPending), ...turn.fresh];
  if (!(await decideFlags(ctx, guild, settings, said))) return sendFailed(ctx, core, place, turn, new Error("AI budget used"), now);
  // A new agent, or one too old: this turn starts the conversation over, so it is told everything again.
  const restart = convo.has_agent ? staleness(convo, now) : "new";
  if (restart) convo.told = "{}";
  const speakers = [...new Map(said.flatMap(heard => (heard.user ? [[heard.user.id, heard.user] as const] : []))).values()];
  const known = turn.known ?? [];
  const missing = speakers.filter(who => !known.some(person => person.user_id === who.id)).map(who => who.id);
  const people = [...known, ...(await peopleRows(ctx, guild, missing))];

  const lines = [contentLine(settings), ...(await contextLines(ctx, convo, settings, people, speakers, now))];
  const chatChannel = guild !== "" && settings.chatChannels.includes(convo.channel_id);
  const ids = new Set(said.flatMap(heard => (heard.id ? [heard.id] : [])));
  const before = guild && !chatChannel && turn.kind === "reply" ? linesBefore(convo, ids, now, true) : null;
  if (before) lines.push(before);
  const crisis: string[] = [];
  let hushed = false;
  for (const heard of said) {
    if (!heard.user || !heard.flags) continue;
    const name = clean(heard.user.name, 80);
    if (heard.flags.crisis > DECIDE.crisis) { lines.push(fillTemplate(BOT.safety, { name })); crisis.push(heard.user.id); }
    if (guild && heard.flags.hush > DECIDE.hush) { lines.push(fillTemplate(BOT.hush, { name })); hushed = true; }
    if (PICTURES && settings.pictures && heard.flags.picture > DECIDE.picture && !(await takePicture(ctx, guild, heard.user.id, now, PICTURE_CAPS))) {
      lines.push(fillTemplate(BOT.noPictures, { name }));
    }
  }
  lines.push(...(turn.extra ?? []));
  const text = [lines.join("\n"), saidText(said)].filter(Boolean).join("\n");

  const last = [...said].reverse().find(heard => heard.user)?.user;
  const options: AgentSendOptions = {
    ...(turn.stream ? { stream: turn.stream } : {}),
    ...(last ? { user: last } : {}),
    data: { kind: turn.kind, guild, to: speakers.map(who => who.id).join(","), ...(crisis.length ? { crisis: crisis.join(",") } : {}), ...turn.data },
    ...attachments(said),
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
    return sendFailed(ctx, core, place, turn, error, now);
  }
  if (restart) {
    convo.started_at = now;
    convo.turns = 0;
  }
  convo.busy_turn = started.turn;
  convo.busy_at = now;
  convo.has_agent = 1;
  convo.used_at = now;
  convo.turns += 1;
  const newest = [...ids].pop();
  if (newest) convo.seen_id = newest;
  if (speakers.length) convo.last_addressed_at = now;
  if (hushed) convo.hush_until = now + DAY;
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
  if (/isn't added|can't (post|see|send)|permission|no channel to stream/i.test(said)) return "refused";
  return "failed";
}

async function sendFailed(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn, error: unknown, now: number): Promise<Sent> {
  const { guild, convo } = place;
  const why = sendError(error);
  const drop = () => (turn.waiting.length ? dropPending(ctx, guild, convo.key, turn.waiting[turn.waiting.length - 1]!.id) : undefined);
  if (why === "turns" && guild && turn.kind !== "chime") {
    // All of the bot's turns are busy: a channel's messages wait (a timer and the next turn's end try again), 2 minutes at most.
    const oldest = turn.waiting[0]?.at ?? now;
    if (oldest < now - 2 * MINUTE) {
      await drop();
      await place.tell(SAY.lostTrack);
      return { result: "refused", text: SAY.lostTrack };
    }
    for (const heard of turn.fresh) await addPending(ctx, guild, convo.key, toPending(heard));
    await core.timers.set({ guild, kind: "drain", key: convo.key, when: 15_000, sooner: true });
    return { result: "queued" };
  }
  await drop();
  if (why === "budget") {
    await markRest(ctx, now);
    if (turn.kind !== "chime") await restLine(ctx, place, now, nextMidnight(now), false);
    return { result: "resting" };
  }
  if (turn.kind === "chime") return { result: "refused" };
  if (why === "turns") {
    await place.tell(SAY.dmBusy);
    return { result: "refused", text: SAY.dmBusy };
  }
  if (why === "refused") return { result: "refused", text: errorText(error) };
  core.log(`couldn't start a turn in ${convo.key}: ${errorText(error)}`);
  const told = jsonOf<Record<string, string | number>>(convo.limits_told, {});
  if (Number(told.think ?? 0) < now - 10 * MINUTE) {
    convo.limits_told = JSON.stringify({ ...told, think: now });
    await saveConvo(ctx, convo);
    await place.tell(SAY.cantThink);
  }
  return { result: "refused", text: SAY.cantThink };
}

/** Why a conversation's agent starts over before this turn (notes stay), or "" when it doesn't. */
function staleness(convo: Convo, now: number): string {
  if (convo.turns >= FRESH_START_TURNS) return `${FRESH_START_TURNS} turns`;
  return now - convo.started_at > FRESH_DAYS * DAY ? `${FRESH_DAYS} days` : "";
}

/** A new agent is about to start: at AGENTS_BEFORE_RESET, the least recently used one is reset first. */
async function makeRoom(ctx: Ctx, core: CharacterCore): Promise<void> {
  const [count] = await ctx.sql.query<{ n: number }>("select count(*) as n from character_convos where has_agent = 1");
  if ((count?.n ?? 0) < AGENTS_BEFORE_RESET) return;
  const [oldest] = await ctx.sql.query<{ guild_id: string; key: string }>("select guild_id, key from character_convos where has_agent = 1 order by used_at limit 1");
  if (!oldest) return;
  await ctx.sql.exec("update character_convos set has_agent = 0 where guild_id = ? and key = ?", oldest.guild_id, oldest.key);
  await ctx.agent(oldest.key, AGENT).reset();
  core.log(`made room for a new conversation: reset ${oldest.key}, the least recently used`);
}

// The safety, picture and hush checks (ctx.decide). Asked when a turn is sent, all of a batch's in one call.

export const CHECKS = {
  crisis: { type: "noul", instructions: "The writer says they may hurt or kill themselves, are in danger, or are being hurt by someone, in any language. Jokes, exaggeration (\"this homework is killing me\", \"lol kms\") and things happening to story characters are not." },
  picture: { type: "noul", instructions: "The message asks the character to make, draw, show or send a picture or image." },
  hush: { type: "noul", instructions: "The message asks the character to be quiet, stop joining in, stop talking or go away, or complains that it talks too much." },
} as const;

/** The checks to ask in a place (pictures only where they're on, hush only in servers). */
export function checksFor(guild: string, settings: CharacterSettings): Record<string, NoulQuestion> {
  const questions: Record<string, NoulQuestion> = { crisis: CHECKS.crisis };
  if (PICTURES && settings.pictures) questions.picture = CHECKS.picture;
  if (guild) questions.hush = CHECKS.hush;
  return questions;
}

/** Yes-or-no answers by question: the probability each is true. */
export type Nouls = Record<string, number>;

export async function nouls(ctx: Ctx, state: DecisionState, questions: Record<string, NoulQuestion>): Promise<Nouls> {
  const { answers } = await ctx.decide({ state, questions });
  return Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.noul]));
}

export const flagsOf = (answers: Nouls): Flags => ({ crisis: answers.crisis ?? 0, picture: answers.picture ?? 0, hush: answers.hush ?? 0 });

/** Ask the checks for what is undecided. False when the AI allowance ran out (it rests then). A failure counts as "no". */
async function decideFlags(ctx: Ctx, guild: string, settings: CharacterSettings, said: Heard[]): Promise<boolean> {
  const open = said.filter(heard => heard.user && !heard.flags);
  if (!open.length) return true;
  const questions = checksFor(guild, settings);
  const state = (heard: Heard) => ({ from: heard.user!.name, text: clean(heard.text, 2000) });
  try {
    if (open.length === 1) open[0]!.flags = flagsOf(await nouls(ctx, state(open[0]!), questions));
    else {
      const { results } = await ctx.decide({ items: open.map(heard => ({ state: state(heard), questions })) });
      open.forEach((heard, index) => {
        const answers = results[index]?.answers ?? {};
        heard.flags = flagsOf(Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.noul])));
      });
    }
  } catch (error) {
    if (/budget/i.test(errorText(error))) {
      await markRest(ctx, Date.now());
      return false;
    }
    console.warn(`[character] the checks failed, answered without them: ${errorText(error)}`);
    for (const heard of open) heard.flags = { crisis: 0, picture: 0, hush: 0 };
  }
  return true;
}

// Waiting messages, as rows.

function toPending(heard: Heard): Omit<Pending, "id"> {
  return {
    message_id: heard.id, user_id: heard.user?.id ?? "", user_name: heard.user?.name ?? "", text: heard.text,
    images: JSON.stringify(heard.images), audio: JSON.stringify(heard.audio), flags: heard.flags ? JSON.stringify(heard.flags) : "", at: heard.at,
  };
}

function fromPending(row: Pending): Heard {
  return {
    id: row.message_id, user: row.user_id ? { id: row.user_id, name: row.user_name } : null, text: row.text,
    images: jsonOf<Attachment[]>(row.images, []), audio: jsonOf<Attachment[]>(row.audio, []), flags: row.flags ? jsonOf<Flags | null>(row.flags, null) : null, at: row.at,
  };
}

/** The pictures (4) and voice messages (5) people sent with what's in the turn. */
function attachments(said: readonly Heard[]): Pick<AgentSendOptions, "images" | "audio"> {
  const images = said.flatMap(heard => heard.images).slice(0, 4);
  const audio = said.flatMap(heard => heard.audio).slice(0, 5);
  return { ...(images.length ? { images } : {}), ...(audio.length ? { audio } : {}) };
}

// The `agent` event: a turn ended. Note what it answered (for follow-ups), post a join-in or the crisis line, free the
// conversation, then send what waited there, and the conversation that waited longest for room.

export async function turnEnded(event: AgentEvent, ctx: Ctx, core: CharacterCore): Promise<void> {
  const guild = event.data.guild ?? event.guild ?? "";
  const convo = await findConvo(ctx, guild, event.agent.key);
  if (!convo) return;
  const now = Date.now();
  if (convo.busy_turn === event.turn) {
    convo.busy_turn = null;
    convo.busy_at = null;
  }
  const kind = event.data.kind;
  const tell = postIn(core, guild, convo.channel_id);
  if (event.phase === "done") {
    if (kind === "chime") await postJoinIn(core, convo, event, now);
    else if (event.data.to && event.text) {
      convo.last_reply = fitText(event.text, 300);
      convo.last_reply_at = now;
      convo.last_reply_to = JSON.stringify(event.data.to.split(","));
    }
    if (event.data.crisis) await crisisLine(core, guild, event.data.crisis.split(","), tell);
  } else if (event.error?.code === "budget") {
    await markRest(ctx, now);
  } else {
    core.log(`a turn in ${convo.key} ended with ${event.error?.code ?? "an error"}: ${event.error?.message ?? ""}`);
  }
  await saveConvo(ctx, convo);
  if (!isBusy(convo, now)) await sendWaiting(ctx, core, convo, event.channel === convo.channel_id ? true : { channel: convo.channel_id });
  const other = await oldestWaiting(ctx, { guild, key: convo.key }, now - STALE_MS);
  if (other) await drain(ctx, core, other.guild_id, other.key);
}

/** A conversation's waiting messages as one turn (from an agent event or the drain timer). */
async function sendWaiting(ctx: Ctx, core: CharacterCore, convo: Convo, stream: Stream): Promise<void> {
  const waiting = await listPending(ctx, convo.guild_id, convo.key);
  if (!waiting.length) return;
  const settings = await core.settings(convo.guild_id);
  const place: Place = { guild: convo.guild_id, convo, settings, tell: postIn(core, convo.guild_id, convo.channel_id) };
  const until = await restingUntil(ctx, Date.now());
  if (until) {
    await dropPending(ctx, convo.guild_id, convo.key);
    await restLine(ctx, place, Date.now(), until, false);
    return;
  }
  await sendTurn(ctx, core, place, { waiting, fresh: [], stream, kind: "batch" });
}

/** The drain timer, and the turn after another ends: a conversation's messages that waited for room. */
export async function drain(ctx: Ctx, core: CharacterCore, guild: string, key: string): Promise<void> {
  const convo = await findConvo(ctx, guild, key);
  if (!convo || isBusy(convo, Date.now())) return;
  await sendWaiting(ctx, core, convo, { channel: convo.channel_id });
}

/** A join-in's answer: posted unless it said (skip), or came too late (45 s after the message, or 3 newer lines). */
async function postJoinIn(core: CharacterCore, convo: Convo, event: AgentEvent, now: number): Promise<void> {
  const text = event.text.trim();
  const after = event.data.after ? BigInt(event.data.after) : 0n;
  const newer = linesOf(convo).filter(([id]) => BigInt(id) > after).length;
  const late = now - Number(event.data.at ?? 0) > JOIN_IN.lateSeconds * 1000 || newer > JOIN_IN.lateLines;
  if (!text || /^\(?skip\)?[.!]?$/i.test(text) || late) {
    convo.chime_answered = 1;
    return;
  }
  const posted = await core.post({ guild: convo.guild_id, channel: convo.channel_id, purpose: "join-in" }, harmless(text));
  // It can't post there (no Send Messages, a deleted channel): no join-ins there for the longest gap.
  if (!posted.ok && posted.problem !== "busy") convo.chime_gap = JOIN_IN.maxGapMinutes;
}

/** The helpline line after an answer that stepped out of character, once per person an hour. */
async function crisisLine(core: CharacterCore, guild: string, people: string[], tell: (text: string) => Promise<void>): Promise<void> {
  let due = false;
  for (const user of people) if ((await core.cooldown(guild, user, "crisis", HOUR)) === 0) due = true;
  if (!due) return;
  await tell(SAY.crisis);
  core.log("crisis line sent");
}

/** Text that pings nobody: user, role and channel mentions, @everyone and @here broken with a zero-width space. */
export const harmless = (text: string) => text.replace(/<@/g, "<@​").replace(/@(everyone|here)/g, "@​$1");
