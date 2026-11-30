// Sending turns, one at a time per conversation. While a turn runs (`busy_turn`), what comes for it waits in
// character_pending; when the turn's `agent` event comes, everything that waited goes in one turn (the newest 20),
// answered together (a channel's has a `drain` timer too, for a turn whose end never comes). When all 4 of the bot's
// turns are busy, a channel's message waits too (the `drain` timer, and the next turn that ends, try again; after 2
// minutes it's dropped with a line), and a DM is asked to send again. Before a send, a conversation over FRESH_DAYS old,
// past FRESH_START_TURNS turns, or with a changed persona starts over; at 900 agents the least recently used one is
// reset.
import type { AgentEvent, AgentSendOptions, Ctx, DecisionState, NoulQuestion } from "camel-bots";
import { isDayBudget, errorText, fillTemplate, fitText, isBusy, timestamp } from "../core/index.ts";
import { DECIDE, DM_CHAT, FRESH_DAYS, FRESH_START_TURNS, JOIN_IN, PICTURE_CAPS, PICTURES } from "./config.ts";
import { BOT, SAY } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import { INSTRUCTIONS } from "./instructions.ts";
import type { CharacterCore, CharacterSettings } from "./settings.ts";
import {
  DAY, HOUR, MINUTE, addPending, claimTurn, dropPending, findConvo, givePicture, hasPending, jsonOf, linesOf, listPending, oldestWaiting,
  peopleRows, recordTurn, saveConvo, takePicture, utcDay, type Convo, type Pending, type Person,
} from "./store.ts";
import { clean, contentLine, contextLines, hash, linesBefore, saidText, type ContextLine, type Flags, type Heard } from "./turn.ts";

export const AGENT = "character";
/** A turn's busy mark older than this counts as free (camel ends a turn after 90 seconds). */
const STALE_MS = 3 * MINUTE;
/** The most a turn answers at once: the newest of what waited. */
const BATCH_MAX = 20;
/** A turn's text at most: camel takes 16,000 characters a send. */
const MAX_TEXT = 15_000;
/** The agent's instructions, hashed: a conversation started with others starts over (a persona changed in a release). */
const PERSONA = hash(INSTRUCTIONS);
const REST_KEY = "character:rest";
const REST_SAID_KEY = "character:rest-said";
/** Try again every hour in case the owner's AI renewed or they bought credits. */
const RETRY_MS = HOUR;

export type Kind = "reply" | "batch" | "chime" | "starter" | "say" | "welcome";
/** Where a turn's answer streams: as the event's reply (from an agent event, a new message in its channel), or into a channel. */
export type Stream = true | { channel: string };
export type Sent = { result: "sent" | "queued" | "resting" | "refused"; text?: string; until?: number };

/** Says a line somewhere: a reply where there is a message to answer, or a post in the conversation's channel. */
export type Teller = (text: string) => Promise<void>;

/**
 * A conversation as a turn is sent in it, how to say a short line there (`tell`: a reply, or a post in its channel),
 * and whether a person talked to it (`react`: 💤 their message when it rests).
 */
export interface Place { guild: string; convo: Convo; settings: CharacterSettings; tell: Teller; react?: boolean }

/** A turn is running in the conversation (a mark older than STALE_MS counts as none). */
export const turnRunning = (convo: Convo, now: number) => convo.busy_turn !== null && (convo.busy_at ?? 0) > now - STALE_MS;

/** How a line is said where there is no message to reply to: posted in the conversation's channel. */
export const postIn = (core: CharacterCore, to: Pick<Convo, "guild_id" | "channel_id">): Teller =>
  async text => { await core.post({ guild: to.guild_id, channel: to.channel_id, purpose: "chat" }, text); };

// While out of AI the bot tries again every hour and gives camel's words for the pause.

export async function restingUntil(ctx: Ctx, now: number): Promise<number | null> {
  const until = await ctx.shared.kv.get<number>(REST_KEY);
  return typeof until === "number" && until > now ? until : null;
}

/** When camel says AI comes back by itself (`error.backAt`, epoch ms), or null when it doesn't say. */
function backAt(error: unknown): number | null {
  const back = error && typeof error === "object" && "backAt" in error ? error.backAt : null;
  return typeof back === "number" && Number.isFinite(back) && back > Date.now() ? back : null;
}

export async function markRest(ctx: Ctx, now: number, said: string, back: number | null): Promise<void> {
  await ctx.shared.kv.set(REST_SAID_KEY, { said: fitText(said.trim() || SAY.outOfAi, 300), back });
  await ctx.shared.kv.set(REST_KEY, now + RETRY_MS);
}

export async function restSaid(ctx: Ctx, now: number): Promise<{ said: string; back: number | null }> {
  const rest = await ctx.shared.kv.get<{ said: string; back: number | null }>(REST_SAID_KEY);
  const back = rest?.back;
  return { said: rest?.said || SAY.outOfAi, back: typeof back === "number" && Number.isFinite(back) && back > now ? back : null };
}

/** A limit's line once per conversation a day (`limits_told`, written first), else 💤 at most once a minute when `react`. */
export async function limitLine(ctx: Ctx, place: Place, what: string, text: string, react: boolean, now: number): Promise<void> {
  const { convo } = place;
  const told = jsonOf<Record<string, string | number>>(convo.limits_told, {});
  const first = told[what] !== utcDay(now);
  const zzz = !first && react && (convo.last_react_at ?? 0) <= now - MINUTE;
  if (!first && !zzz) return;
  if (first) convo.limits_told = JSON.stringify({ ...told, [what]: utcDay(now) });
  else convo.last_react_at = now;
  await saveConvo(ctx, convo);
  if (first) await place.tell(text);
  else await ctx.discord.react("💤");
}

/** Give camel's words once per conversation a day, then 💤. Only the platform supplies the persona's {time}. */
export async function restLine(ctx: Ctx, place: Place, now: number, react: boolean): Promise<void> {
  const { said, back } = await restSaid(ctx, now);
  const line = back ? `${fillTemplate(CHARACTER.restText, { time: timestamp(back) })}\n-# ${said}` : said;
  await limitLine(ctx, place, "rest", line, react, now);
}

/** Answer `heard`: it waits while a turn runs here, else goes in a turn with what waited. `person`: their row, counted. */
export async function answer(ctx: Ctx, core: CharacterCore, place: Place, heard: Heard, stream: Stream, kind: Kind, person?: Person): Promise<Sent> {
  const { guild, convo } = place;
  if (turnRunning(convo, heard.at)) {
    await addPending(ctx, guild, convo.key, heard);
    // The turn's end sends it. If that agent event is lost, the turn counts as gone after STALE_MS, and the drain timer sends it.
    if (guild) await core.timers.set({ guild, kind: "drain", key: convo.key, when: STALE_MS + 15_000, sooner: true });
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
  const empty: Heard = { id: null, user: null, text: "", images: [], audio: [], flags: null, at: now };
  const all = [...turn.waiting.map(row => jsonOf<Heard>(row.heard, empty)), ...turn.fresh];
  // The newest BATCH_MAX: older waiting messages go with the turn (what it says stays under camel's 16,000 characters).
  const said = all.slice(-BATCH_MAX);
  // ctx.decide told to wait: a channel's messages wait for the checks, a DM is asked again. The newest are asked first,
  // so a wait doesn't ask them again each time.
  const waitable = mayWait(place, turn, now);
  const mayDefer = waitable || guild === "";
  if (await decideFlags(ctx, guild, settings, said, mayDefer)) {
    return waitable ? waitForRoom(ctx, core, place, turn) : sendFailed(ctx, core, place, turn, "later", null, now);
  }
  // What it changes in the row before the send, put back if the send fails.
  const before = { told: convo.told, hush_until: convo.hush_until };
  // A new agent, or one too old: this turn starts the conversation over, so it is told everything again.
  const restart = !convo.has_agent ? "new"
    : convo.persona !== null && convo.persona !== PERSONA ? "a new persona"
    : convo.turns >= FRESH_START_TURNS ? `${FRESH_START_TURNS} turns`
    : now - convo.started_at > FRESH_DAYS * DAY ? `${FRESH_DAYS} days` : "";
  if (restart) convo.told = "{}";
  const speakers = [...new Map(said.flatMap(heard => (heard.user ? [[heard.user.id, heard.user] as const] : []))).values()];
  const known = turn.known ?? [];
  const people = [...known, ...(await peopleRows(ctx, guild, speakers.filter(who => !known.some(row => row.user_id === who.id)).map(who => who.id)))];

  const chatChannel = guild !== "" && settings.chatChannels.includes(convo.channel_id);
  const { lines: context, told } = await contextLines(ctx, convo, settings, people, speakers, now);
  const ids = new Set(said.flatMap(heard => (heard.id ? [heard.id] : [])));
  // What was said just before, where it didn't see everything (not in DMs or chat channels).
  if (guild && turn.kind === "reply" && !chatChannel) context.push(...linesBefore(convo, ids, now, true).map(text => ({ text })));
  // The checks' lines: hush and pictures.
  const checks: string[] = [];
  const pictured: string[] = [];
  for (const heard of said) {
    if (!heard.user || !heard.flags) continue;
    const name = clean(heard.user.name, 80);
    if (guild && heard.flags.hush > DECIDE.hush && convo.hush_until === before.hush_until) {
      // Hushed for a day: no join-ins or starters here. A chat channel stays one (staff's `chat quiet` stops it).
      checks.push(fillTemplate(chatChannel ? BOT.hushChat : BOT.hush, { name }));
      convo.hush_until = now + DAY;
    }
    if (PICTURES && settings.pictures && heard.flags.picture > DECIDE.picture) {
      if (await takePicture(ctx, guild, heard.user.id, now, PICTURE_CAPS)) pictured.push(heard.user.id);
      else checks.push(fillTemplate(BOT.noPictures, { name }));
    }
  }
  const text = turnText(contentLine(settings), context, [...checks, ...(turn.extra ?? [])], saidText(said));
  // Only the lines that fit are told, so what was left out comes in a later turn.
  convo.told = JSON.stringify(Object.fromEntries([...Object.entries(told), ...text.kept.flatMap(line => (line.mark ? [line.mark] : []))]));
  const last = said.filter(heard => heard.user).pop()?.user;
  const images = said.flatMap(heard => heard.images).slice(0, 4), audio = said.flatMap(heard => heard.audio).slice(0, 5);
  const options: AgentSendOptions = {
    ...(turn.stream ? { stream: turn.stream } : {}), ...(last ? { user: last } : {}),
    ...(images.length ? { images } : {}), ...(audio.length ? { audio } : {}),
    data: { kind: turn.kind, guild, to: speakers.map(who => who.id).join(","), ...turn.data },
  };
  const agent = ctx.agent(convo.key, AGENT);
  let started: { turn: string };
  try {
    if (restart === "new") await makeRoom(ctx, core);
    else if (restart) {
      await agent.reset();
      core.log(`started ${convo.key} over (${restart})`);
    }
    started = await agent.send(text.text, options);
  } catch (error) {
    // Nothing was said: what it would have told, the hush and the day's pictures go back as they were.
    Object.assign(convo, before);
    for (const user of pictured) await givePicture(ctx, guild, user, now);
    return sendFailed(ctx, core, place, turn, sendError(error), error, now);
  }
  Object.assign(convo, {
    busy_turn: started.turn, busy_at: now, has_agent: 1, used_at: now, turns: restart ? 1 : convo.turns + 1, persona: PERSONA,
    started_at: restart ? now : convo.started_at, seen_id: [...ids].pop() ?? convo.seen_id,
    last_addressed_at: speakers.length ? now : convo.last_addressed_at,
  });
  await saveConvo(ctx, convo);
  if (turn.waiting.length) await dropPending(ctx, guild, convo.key, turn.waiting[turn.waiting.length - 1]!.id);
  await recordTurn(ctx, guild, started.turn, convo.key, speakers);
  return { result: "sent" };
}

/**
 * A turn's text under camel's 16,000 characters: the content line, what it's told about the server and people, the
 * checks' lines, then what was said. The content and check lines and what was said always go (past that, the checks'
 * last lines are cut). The server and people lines are added in order while they fit, and `kept` says which did.
 */
function turnText(content: string, context: readonly ContextLine[], checks: readonly string[], said: string): { text: string; kept: ContextLine[] } {
  const room = MAX_TEXT - said.length - 1;
  const always = [content, ...checks].join("\n");
  const kept: ContextLine[] = [];
  let left = room - always.length;
  for (const line of context) {
    if (line.text.length + 1 > left) continue;
    kept.push(line);
    left -= line.text.length + 1;
  }
  const head = [content, ...kept.map(line => line.text), ...checks].join("\n");
  return { text: [head.length <= room ? head : fitText(head, room), said].filter(Boolean).join("\n"), kept };
}

/**
 * An exhausted AI budget, in older platforms' words: a live bot's ("today's AI budget") and a preview's ("camel-builder's own
 * daily limit … is used up"; a dot between digits, as in "$2.50", is part of its sentence). A turn stopped by its own
 * limit ("This turn used its own budget") isn't.
 */
const DAY_BUDGET = /today's AI budget|own daily limit(?:[^.]|(?<=\d)\.(?=\d))*is used up/i;

/** Why a send failed: the limit field first, with camel's words for older platforms. */
function sendError(error: unknown): "budget" | "later" | "refused" | "failed" {
  const said = errorText(error);
  if (isDayBudget(error, DAY_BUDGET)) return "budget";
  // All of the bot's turns are busy, or camel said wait (a rate limit, a backlog's fail-fast): try again in a moment.
  if (/turns running/i.test(said) || isBusy(error)) return "later";
  return /isn't added|can't (post|see|send)|permission|no channel to stream/i.test(said) ? "refused" : "failed";
}

/** Whether a turn may still wait for room or for its checks: a channel's (a DM can't), not a join-in, for 2 minutes at most. */
const mayWait = (place: Place, turn: Turn, now: number) => place.guild !== "" && turn.kind !== "chime" && (turn.waiting[0]?.at ?? now) > now - 2 * MINUTE;

/** A channel's messages that have to wait (all turns busy, camel said wait): kept, and the drain timer and the next turn's end try again. */
async function waitForRoom(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn): Promise<Sent> {
  const { guild, convo } = place;
  for (const heard of turn.fresh) await addPending(ctx, guild, convo.key, heard);
  await core.timers.set({ guild, kind: "drain", key: convo.key, when: 15_000, sooner: true });
  return { result: "queued" };
}

async function sendFailed(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn, why: ReturnType<typeof sendError>, error: unknown, now: number): Promise<Sent> {
  const { guild, convo } = place;
  const chime = turn.kind === "chime";
  if (why === "later" && mayWait(place, turn, now)) return waitForRoom(ctx, core, place, turn);
  if (turn.waiting.length) await dropPending(ctx, guild, convo.key, turn.waiting[turn.waiting.length - 1]!.id);
  // Out of AI: it rests. Its line goes where a person talked to it; a starter, staff's say or a welcome say nothing there.
  const talked = why === "budget" && (turn.kind === "reply" || turn.kind === "batch");
  if (why === "budget") {
    const back = backAt(error);
    await markRest(ctx, now, errorText(error), back);
    if (talked) await restLine(ctx, place, now, place.react === true);
    return { result: "resting", ...(back ? { until: back } : {}) };
  }
  if (chime) return { result: "refused" };
  if (why === "refused") return { result: "refused", text: errorText(error) };
  // Waited 2 minutes for room, a DM that can't wait, or camel's AI failing as the turn starts.
  const line = why === "later" ? (guild ? SAY.lostTrack : SAY.dmBusy) : SAY.cantThink;
  if (why === "failed") console.warn(`[character] couldn't start a turn in ${convo.key}: ${errorText(error)}`);
  if (why === "failed") {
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

// The picture and hush checks (ctx.decide): asked when a turn is sent, all of a batch's in one call.

export const CHECKS = {
  picture: { type: "noul", instructions: "The message asks the character to make, draw, show or send a picture or image." },
  hush: { type: "noul", instructions: "The message asks the character to be quiet, stop joining in, stop talking or go away, or complains that it talks too much." },
} as const;

/** The checks to ask in a place: pictures only where they're on, hush only in servers. */
export function checksFor(guild: string, settings: CharacterSettings): Record<string, NoulQuestion> {
  return { ...(PICTURES && settings.pictures ? { picture: CHECKS.picture } : {}), ...(guild ? { hush: CHECKS.hush } : {}) };
}

/** Yes-or-no answers by question: the probability each is true. */
export type Nouls = Record<string, number>;
const noulsOf = (answers: Record<string, { noul: number }>): Nouls => Object.fromEntries(Object.entries(answers).map(([id, answer]) => [id, answer.noul]));

export async function nouls(ctx: Ctx, state: DecisionState, questions: Record<string, NoulQuestion>): Promise<Nouls> {
  return noulsOf((await ctx.decide({ state, questions })).answers);
}

export const flagsOf = (answers: Nouls): Flags => ({ picture: answers.picture ?? 0, hush: answers.hush ?? 0 });

const stateOf = (heard: Heard) => ({ from: heard.user?.name ?? "", text: clean(heard.text, 2000) });

/**
 * Ask the checks for what is undecided, in one call. When ctx.decide fails (both its allowance and the bot's budget
 * can run out), they answer "no". When it said to wait (`isBusy`), they aren't "no": with `mayDefer` nothing is set and
 * the answer is true, so the turn waits and asks again.
 */
async function decideFlags(ctx: Ctx, guild: string, settings: CharacterSettings, said: Heard[], mayDefer: boolean): Promise<boolean> {
  const open = said.filter(heard => heard.user && !heard.flags);
  const questions = checksFor(guild, settings);
  if (!open.length || !Object.keys(questions).length) return false;
  let answers: Array<Nouls | null>;
  let busy = false;
  try {
    answers = open.length === 1 ? [await nouls(ctx, stateOf(open[0]!), questions)]
      : (await ctx.decide({ items: open.map(heard => ({ state: stateOf(heard), questions })) })).results.map(result => {
        busy ||= isBusy(result.error?.message);
        return result.answers ? noulsOf(result.answers) : null;
      });
  } catch (error) {
    console.warn(`[character] the checks failed, answered without them: ${errorText(error)}`);
    answers = open.map(() => null);
    busy = isBusy(error);
  }
  // An item without an answer (it failed alone, or all did): "no".
  const flags = open.map((heard, index) => (answers[index] ? flagsOf(answers[index]!) : { picture: 0, hush: 0 }));
  if (busy && mayDefer) return true;
  open.forEach((heard, index) => { heard.flags = flags[index]!; });
  return false;
}

// The `agent` event: a turn ended (handled once). Note what it answered (for follow-ups), post a join-in, free the
// conversation, then send what waited there, and the conversation that waited longest for room.

export async function turnEnded(event: AgentEvent, ctx: Ctx, core: CharacterCore): Promise<void> {
  const data = event.data;
  const guild = data.guild ?? event.guild ?? "";
  const convo = await findConvo(ctx, guild, event.agent.key);
  if (!convo || !(await claimTurn(ctx, guild, event.turn))) return;
  const now = Date.now();
  if (convo.busy_turn === event.turn) Object.assign(convo, { busy_turn: null, busy_at: null });
  if (event.phase === "done") {
    if (data.kind === "chime") await postJoinIn(core, convo, event, now);
    else if (data.to && event.text) Object.assign(convo, { last_reply: fitText(event.text, 300), last_reply_at: now, last_reply_to: JSON.stringify(data.to.split(",")) });
  } else if (isDayBudget(event.error, DAY_BUDGET)) await markRest(ctx, now, event.error?.message ?? "", backAt(event.error));
  // Any other error (one turn's own 10-cent limit is code "budget" too): this turn alone, logged.
  else core.log(`a turn in ${convo.key} ended with ${event.error?.code}: ${event.error?.message}`);
  await saveConvo(ctx, convo);
  if (!turnRunning(convo, now)) await sendWaiting(ctx, core, convo, event.channel === convo.channel_id ? true : { channel: convo.channel_id });
  const other = await oldestWaiting(ctx, convo.key, now - STALE_MS);
  if (other) await drain(ctx, core, other.guild_id, other.key);
}

/** A conversation's waiting messages as one turn (from an agent event, or the drain timer). */
async function sendWaiting(ctx: Ctx, core: CharacterCore, convo: Convo, stream: Stream): Promise<void> {
  if (convo.guild_id === "" && !DM_CHAT) {
    await dropPending(ctx, convo.guild_id, convo.key);
    return;
  }
  const waiting = await listPending(ctx, convo.guild_id, convo.key);
  if (!waiting.length) return;
  const place: Place = { guild: convo.guild_id, convo, settings: await core.settings(convo.guild_id), tell: postIn(core, convo) };
  if (!(await restingUntil(ctx, Date.now()))) {
    await sendTurn(ctx, core, place, { waiting, fresh: [], stream, kind: "batch" });
    return;
  }
  // Resting: what waited is dropped, and a person who waited gets its rest line.
  const said = waiting.map(row => jsonOf<Heard | null>(row.heard, null)).filter((heard): heard is Heard => heard?.user != null);
  await dropPending(ctx, convo.guild_id, convo.key);
  if (said.length) await restLine(ctx, place, Date.now(), false);
}

/** The drain timer (and the next turn's end elsewhere): a channel's messages that waited for room. */
export async function drain(ctx: Ctx, core: CharacterCore, guild: string, key: string): Promise<void> {
  const convo = await findConvo(ctx, guild, key);
  if (!convo) return;
  const now = Date.now();
  if (!turnRunning(convo, now)) return sendWaiting(ctx, core, convo, { channel: convo.channel_id });
  // A turn that began since the timer was set is running, and the timers set while it ran folded into this one: its end
  // sends what waits there, and if that event is lost the timer must come back for when the turn counts as gone.
  if (guild && (await hasPending(ctx, guild, key))) {
    await core.timers.set({ guild, kind: "drain", key, when: new Date((convo.busy_at ?? now) + STALE_MS + 15_000) });
  }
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

/** Text that pings nobody: user, role and channel mentions, @everyone and @here broken with a zero-width space. */
export const harmless = (text: string) => text.replace(/<@/g, "<@​").replace(/@(everyone|here)/g, "@​$1");
