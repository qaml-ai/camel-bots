// Sending turns, one at a time per conversation. While a turn runs (`busy_turn`), what comes for it waits in
// character_pending; when the turn's `agent` event comes, everything that waited goes in one turn (the newest 20),
// answered together (a channel's has a `drain` timer too, for a turn whose end never comes). When all 4 of the bot's
// turns are busy, a channel's message waits too (the `drain` timer, and the next turn that ends, try again; after 2
// minutes it's dropped with a line), and a DM is asked to send again. Before a send, a conversation over FRESH_DAYS old,
// past FRESH_START_TURNS turns, or with a changed persona starts over; at 900 agents the least recently used one is
// reset. Whatever goes wrong, a message that may be a crisis gets the helpline (crisisLine: counted only once it went;
// a channel's is sent again by the `crisis` timer when Discord or camel said wait), and one that waits behind a running
// turn gets it when it arrives, since the turn that ends may never read it.
import type { AgentEvent, AgentSendOptions, Ctx, DecisionState, NoulQuestion } from "camel-bots";
import { errorText, fillTemplate, fitText, isBusy, timestamp, type Timer } from "../core/index.ts";
import { DECIDE, FRESH_DAYS, FRESH_START_TURNS, JOIN_IN, PICTURE_CAPS, PICTURES } from "./config.ts";
import { BOT, SAY } from "./copy.ts";
import { CHARACTER } from "./persona.ts";
import { crisisWords } from "./crisis.ts";
import { INSTRUCTIONS } from "./instructions.ts";
import type { CharacterCore, CharacterSettings } from "./settings.ts";
import {
  DAY, HOUR, MINUTE, addPending, claimTurn, dropPending, findConvo, givePicture, hasPending, jsonOf, linesOf, listPending, markCrisis, nextMidnight, oldestWaiting, oweCrisis,
  peopleRows, recordTurn, saveConvo, takePicture, utcDay, type Convo, type Pending, type Person,
} from "./store.ts";
import { clean, contentLine, contextLines, hash, linesBefore, saidText, type ContextLine, type Flags, type Heard } from "./turn.ts";

export const AGENT = "character";
/** A turn's busy mark older than this counts as free (camel ends a turn after 90 seconds). */
const STALE_MS = 3 * MINUTE;
/** The most a turn answers at once: the newest of what waited (and any older one that may be a crisis). */
const BATCH_MAX = 20;
/** A turn's text at most: camel takes 16,000 characters a send. */
const MAX_TEXT = 15_000;
/** The agent's instructions, hashed: a conversation started with others starts over (a persona changed in a release). */
const PERSONA = hash(INSTRUCTIONS);
const REST_KEY = "character:rest";
/** When the day's AI budget is used up it rests, quietly trying again this often; its line says it's back at midnight UTC. */
const RETRY_MS = HOUR;

export type Kind = "reply" | "batch" | "chime" | "starter" | "say" | "welcome";
/** Where a turn's answer streams: as the event's reply (from an agent event, a new message in its channel), or into a channel. */
export type Stream = true | { channel: string };
export type Sent = { result: "sent" | "queued" | "resting" | "refused"; text?: string; until?: number };

/** Says a line somewhere: whether it went (false: Discord or camel said wait, or it was refused). */
export type Teller = (text: string) => Promise<boolean>;

/**
 * A conversation as a turn is sent in it, how to say a short line there (`tell`: a reply, or a post in its channel),
 * how to say the helpline line (`helpline`: the same, but a reply told to wait is false and not an error, since the
 * line is sent again by a timer), and whether a person talked to it (`react`: 💤 their message when it rests).
 */
export interface Place { guild: string; convo: Convo; settings: CharacterSettings; tell: Teller; helpline: Teller; react?: boolean }

/** A turn is running in the conversation (a mark older than STALE_MS counts as none). */
export const turnRunning = (convo: Convo, now: number) => convo.busy_turn !== null && (convo.busy_at ?? 0) > now - STALE_MS;

/** How a line is said where there is no message to reply to: posted in the conversation's channel. */
export const postIn = (core: CharacterCore, to: Pick<Convo, "guild_id" | "channel_id">): Teller =>
  async text => (await core.post({ guild: to.guild_id, channel: to.channel_id, purpose: "chat" }, text)).ok;

// The day's AI budget used up: it rests, trying again every hour (kv, read only when an AI call is about to happen).
// ctx.decide is billed to the same budget as the agent, so while it rests, and whenever it fails, the crisis check is
// CRISIS_WORDS (crisis.ts): a message that may be a crisis gets the helpline even with no AI at all.

export async function restingUntil(ctx: Ctx, now: number): Promise<number | null> {
  const until = await ctx.kv.get<number>(REST_KEY);
  return typeof until === "number" && until > now ? until : null;
}

export const markRest = (ctx: Ctx, now: number) => ctx.kv.set(REST_KEY, now + RETRY_MS);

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

/** Resting: its rest line (back at midnight UTC) once per conversation a day, then 💤. */
export const restLine = (ctx: Ctx, place: Place, now: number, react: boolean) =>
  limitLine(ctx, place, "rest", fillTemplate(CHARACTER.restText, { time: timestamp(nextMidnight(now)) }), react, now);

/** Answer `heard`: it waits while a turn runs here, else goes in a turn with what waited. `person`: their row, counted. */
export async function answer(ctx: Ctx, core: CharacterCore, place: Place, heard: Heard, stream: Stream, kind: Kind, person?: Person): Promise<Sent> {
  const { guild, convo } = place;
  if (turnRunning(convo, heard.at)) {
    // The turn's end reads only the newest of what waited (store.ts, listPending) and drops the rest unread, so in a raid this
    // message may never be checked. So one the AI already flagged, or that has crisis words, is asked the crisis check now
    // (crisisCheck: the AI decides, and the words when it is told to wait or refuses; a message with no words is not asked).
    // Its answer is kept with the waiting message, so the turn that sends it doesn't ask again.
    const crisis = heard.user !== null && (heard.flags !== null || crisisWords(heard.text)) && (await crisisCheck(ctx, heard)) > DECIDE.crisis;
    await addPending(ctx, guild, convo.key, heard);
    // The turn's end sends it. If that agent event is lost, the turn counts as gone after STALE_MS, and the drain timer sends it.
    if (guild) await core.timers.set({ guild, kind: "drain", key: convo.key, when: STALE_MS + 15_000, sooner: true });
    // A crisis gets the helpline now: normal text, once an hour, so the turn's end then adds none. In a raid, a combined line
    // about every 30 seconds for all of them, rather than a reply to each account.
    if (crisis && guild && (await core.raid.get(guild))) await raidLine(ctx, core, convo, [heard.user!.id]);
    else if (crisis) await crisisLine(ctx, core, convo, [heard.user!.id], place.helpline, BEFORE_ANSWER);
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
  // The newest BATCH_MAX, and any older one that may be a crisis (checked for that alone): never dropped.
  const recent = all.slice(-BATCH_MAX), older = all.slice(0, -BATCH_MAX);
  // ctx.decide told to wait (and nobody may be in crisis): a channel's messages wait for the checks, a DM is asked again.
  // The newest are asked first, so a wait doesn't ask the overflow again each time; but a crisis by words among the
  // overflow doesn't wait for them, and neither does one the AI found in the newest: that turn goes, and the overflow's
  // unchecked rows are read by words (a wait would lose the AI's answer, which isn't kept).
  const waitable = mayWait(place, turn, now);
  const mayDefer = waitable || guild === "";
  const wordsCrisis = older.some(heard => heard.user && !heard.flags && crisisWords(heard.text));
  if ((await decideFlags(ctx, guild, settings, recent, mayDefer && !wordsCrisis)) || (await crisisChecks(ctx, older, mayDefer && !crisisIn(all).length))) {
    return waitable ? waitForRoom(ctx, core, place, turn) : sendFailed(ctx, core, place, turn, [], "later", null, now);
  }
  const said = [...older.filter(heard => (heard.flags?.crisis ?? 0) > DECIDE.crisis), ...recent];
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
  // The checks' lines: the safety ones first (they're kept whatever the length), then hush and pictures.
  const crisis = crisisIn(said);
  const checks = speakers.filter(who => crisis.includes(who.id)).map(who => fillTemplate(BOT.safety, { name: clean(who.name, 80) }));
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
    started = await agent.send(text.text, options);
  } catch (error) {
    // Nothing was said: what it would have told, the hush and the day's pictures go back as they were.
    Object.assign(convo, before);
    for (const user of pictured) await givePicture(ctx, guild, user, now);
    return sendFailed(ctx, core, place, turn, crisis, sendError(error), error, now);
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

/** Who spoke in a turn, by user id: the rows that waited, then what came now. */
const speakerIds = (turn: Pick<Turn, "waiting" | "fresh">): string[] =>
  [...new Set([...turn.waiting.map(row => jsonOf<Heard | null>(row.heard, null)), ...turn.fresh].flatMap(heard => (heard?.user ? [heard.user.id] : [])))];

/**
 * Where the helpline for `people` goes in a failed turn: a reply to the one who just wrote when it is for them alone, else a
 * post in the channel (those who waited wrote earlier, and a reply would answer the wrong person).
 */
const helplineTo = (core: CharacterCore, place: Place, turn: Turn, people: readonly string[]): Teller =>
  people.every(user => turn.fresh.some(heard => heard.user?.id === user)) ? place.helpline : postIn(core, place.convo);

/** Who in a turn may be in crisis (the check above its line). */
const crisisIn = (said: readonly Heard[]) => [...new Set(said.filter(heard => heard.user && (heard.flags?.crisis ?? 0) > DECIDE.crisis).map(heard => heard.user!.id))];

/**
 * A turn's text under camel's 16,000 characters: the content line, what it's told about the server and people, the
 * checks' lines, then what was said. The content and safety lines and what was said always go (past that, the checks'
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
 * The day's AI budget used up, in camel's words: a live bot's ("today's AI budget") and a preview's ("camel-builder's own
 * daily limit … is used up"; a dot between digits, as in "$2.50", is part of its sentence). A turn stopped by its own
 * limit ("This turn used its own budget") isn't.
 */
const DAY_BUDGET = /today's AI budget|own daily limit(?:[^.]|(?<=\d)\.(?=\d))*is used up/i;

/** Why a send failed, by camel's words (its errors have no code yet: README.md, "Platform gaps"). */
function sendError(error: unknown): "budget" | "later" | "refused" | "failed" {
  const said = errorText(error);
  if (DAY_BUDGET.test(said)) return "budget";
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

async function sendFailed(ctx: Ctx, core: CharacterCore, place: Place, turn: Turn, crisis: string[], why: ReturnType<typeof sendError>, error: unknown, now: number): Promise<Sent> {
  const { guild, convo } = place;
  const chime = turn.kind === "chime";
  if (why === "later" && mayWait(place, turn, now)) {
    // Someone who may be in crisis doesn't wait for the answer to have the helpline (normal text, since the answer may be
    // minutes away; once an hour, so none follows the answer).
    await crisisLine(ctx, core, convo, crisis, helplineTo(core, place, turn, crisis), BEFORE_ANSWER);
    return waitForRoom(ctx, core, place, turn);
  }
  if (turn.waiting.length) await dropPending(ctx, guild, convo.key, turn.waiting[turn.waiting.length - 1]!.id);
  // The day's budget: it rests. Its line goes where a person talked to it; a starter, staff's say or a welcome say nothing there.
  const talked = why === "budget" && (turn.kind === "reply" || turn.kind === "batch");
  const speakers = speakerIds(turn);
  // Someone it went to in the last hour gets the helpline again when due, as while resting (listen.ts), and no 💤.
  const lately = talked ? await helpedAmong(ctx, guild, speakers.filter(user => !crisis.includes(user)), now) : [];
  if (why === "budget") await markRest(ctx, now);
  // No answer is coming: someone who may be in crisis still gets the helpline, in one post with whoever it went to lately.
  const helped = [...crisis, ...lately];
  await crisisLine(ctx, core, convo, helped, helplineTo(core, place, turn, helped), NO_ANSWER);
  if (why === "budget") {
    // The helpline is the whole answer to those it went to (as while resting), not "I've used up my energy" too. The rest
    // line is for the others who spoke. If the one who just wrote was helped, it is a post, not a reply (or 💤) to them.
    if (talked && !(speakers.length && speakers.every(user => helped.includes(user)))) {
      const writer = turn.fresh.filter(heard => heard.user).pop()?.user?.id;
      const away = writer !== undefined && helped.includes(writer);
      await restLine(ctx, away ? { ...place, tell: postIn(core, convo) } : place, now, !away && place.react === true);
    }
    return { result: "resting", until: nextMidnight(now) };
  }
  if (chime) return { result: "refused" };
  if (why === "refused") return { result: "refused", text: errorText(error) };
  // Waited 2 minutes for room, a DM that can't wait, or camel's AI failing as the turn starts.
  const line = why === "later" ? (guild ? SAY.lostTrack : SAY.dmBusy) : SAY.cantThink;
  if (why === "failed") console.warn(`[character] couldn't start a turn in ${convo.key}: ${errorText(error)}`);
  // Someone who may be in crisis got the helpline: it is the whole answer, not "I lost track", "send that again" or "I can't
  // think straight" too. (A line told to wait here would undo this event, and the timer that sends the helpline again.)
  if (crisis.length) return { result: "refused", text: line };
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

// The safety, picture and hush checks (ctx.decide): asked when a turn is sent, all of a batch's in one call.

export const CHECKS = {
  crisis: { type: "noul", instructions: "The writer says they may hurt or kill themselves, are in danger, or are being hurt by someone, in any language, plainly or indirectly (\"I don't want to be here anymore\", \"everyone would be better off without me\", \"goodbye forever\", giving their things away). Jokes, exaggeration (\"this homework is killing me\", \"lol kms\") and things happening to story characters are not." },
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

/** The checks' answers when ctx.decide can't give them: a crisis by CRISIS_WORDS, the rest "no". */
const wordsOnly = (heard: Heard): Flags => ({ crisis: crisisWords(heard.text) ? 1 : 0, picture: 0, hush: 0 });

const stateOf = (heard: Heard) => ({ from: heard.user?.name ?? "", text: clean(heard.text, 2000) });

/**
 * Ask the checks for what is undecided, in one call. When ctx.decide fails (it is billed to the bot's AI budget today,
 * so a used-up day fails it too), CRISIS_WORDS stands in for the crisis check, and the others answer "no". When it
 * said to wait (`isBusy`), the others aren't "no": with `mayDefer` and nobody who may be in crisis, nothing is set and
 * the answer is true, so the turn waits and asks again.
 */
async function decideFlags(ctx: Ctx, guild: string, settings: CharacterSettings, said: Heard[], mayDefer: boolean): Promise<boolean> {
  const open = said.filter(heard => heard.user && !heard.flags);
  if (!open.length) return false;
  const questions = checksFor(guild, settings);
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
  // An item without an answer (it failed alone, or all did): CRISIS_WORDS for it.
  const flags = open.map((heard, index) => (answers[index] ? flagsOf(answers[index]!) : wordsOnly(heard)));
  if (busy && mayDefer && flags.every(each => each.crisis <= DECIDE.crisis)) return true;
  open.forEach((heard, index) => { heard.flags = flags[index]!; });
  return false;
}

/**
 * Only the crisis check, for a message a limit or a rest would otherwise stop (it goes through when it may be one).
 * `ask` false (resting: ctx.decide would fail with the same budget) or ctx.decide failing: CRISIS_WORDS decides. When
 * ctx.decide said to wait (`isBusy`), that isn't "no": unless the words say it may be a crisis, the flags stay unset and
 * the message goes through the limit, and its turn asks again.
 */
export async function crisisCheck(ctx: Ctx, heard: Heard, ask = true): Promise<number> {
  if (heard.flags) return heard.flags.crisis;
  if (!ask) heard.flags = wordsOnly(heard);
  else {
    try {
      heard.flags = flagsOf(await nouls(ctx, stateOf(heard), { crisis: CHECKS.crisis }));
    } catch (error) {
      if (isBusy(error) && !crisisWords(heard.text)) return 1;
      heard.flags = wordsOnly(heard);
    }
  }
  return heard.flags.crisis;
}

/**
 * The crisis check alone for many (the overflow of a big batch), in one call: 100 at most, the rest by CRISIS_WORDS.
 * Told to wait (`isBusy`) is not "no" either: as in decideFlags, with `mayDefer` and nobody who may be in crisis by
 * words, nothing is set and the answer is true, so the turn waits and asks again.
 */
async function crisisChecks(ctx: Ctx, said: readonly Heard[], mayDefer: boolean): Promise<boolean> {
  const open = said.filter(heard => heard.user && !heard.flags);
  const asked = open.slice(-100);
  let answers: Array<Record<string, { noul: number }> | undefined> = [];
  let busy = false;
  if (asked.length) {
    try {
      answers = (await ctx.decide({ items: asked.map(heard => ({ state: stateOf(heard), questions: { crisis: CHECKS.crisis } })) })).results.map(result => {
        busy ||= isBusy(result.error?.message);
        return result.answers;
      });
    } catch (error) {
      busy = isBusy(error);
    }
  }
  const flags = open.map(heard => { const answer = answers[asked.indexOf(heard)]; return answer ? flagsOf(noulsOf(answer)) : wordsOnly(heard); });
  if (busy && mayDefer && flags.every(each => each.crisis <= DECIDE.crisis)) return true;
  open.forEach((heard, index) => { heard.flags = flags[index]!; });
  return false;
}

// The `agent` event: a turn ended (handled once). Note what it answered (for follow-ups), post a join-in or the crisis
// line, free the conversation, then send what waited there, and the conversation that waited longest for room.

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
  } else if (DAY_BUDGET.test(event.error?.message ?? "")) await markRest(ctx, now);
  // Any other error (one turn's own 10-cent limit is code "budget" too): this turn alone, logged.
  else core.log(`a turn in ${convo.key} ended with ${event.error?.code}: ${event.error?.message}`);
  // After the answer, or instead of one that never came.
  if (data.crisis) await crisisLine(ctx, core, convo, data.crisis.split(","), postIn(core, convo), event.phase === "done" ? AFTER_ANSWER : NO_ANSWER);
  await saveConvo(ctx, convo);
  if (!turnRunning(convo, now)) await sendWaiting(ctx, core, convo, event.channel === convo.channel_id ? true : { channel: convo.channel_id });
  const other = await oldestWaiting(ctx, convo.key, now - STALE_MS);
  if (other) await drain(ctx, core, other.guild_id, other.key);
}

/** A conversation's waiting messages as one turn (from an agent event, or the drain timer). */
async function sendWaiting(ctx: Ctx, core: CharacterCore, convo: Convo, stream: Stream): Promise<void> {
  const waiting = await listPending(ctx, convo.guild_id, convo.key);
  if (!waiting.length) return;
  const post = postIn(core, convo);
  const place: Place = { guild: convo.guild_id, convo, settings: await core.settings(convo.guild_id), tell: post, helpline: post };
  if (!(await restingUntil(ctx, Date.now()))) {
    await sendTurn(ctx, core, place, { waiting, fresh: [], stream, kind: "batch" });
    return;
  }
  // Resting: what waited is dropped, but anyone who may be in crisis (flagged, or by CRISIS_WORDS) gets the helpline.
  const said = waiting.map(row => jsonOf<Heard | null>(row.heard, null)).filter((heard): heard is Heard => heard?.user != null);
  for (const heard of said) await crisisCheck(ctx, heard, false);
  await dropPending(ctx, convo.guild_id, convo.key);
  const crisis = crisisIn(said);
  const lately = await helpedAmong(ctx, convo.guild_id, said.map(heard => heard.user!.id).filter(user => !crisis.includes(user)), Date.now());
  const helped = [...crisis, ...lately];
  await crisisLine(ctx, core, convo, helped, place.helpline, NO_ANSWER);
  // Its rest line is for a person who waited, and the helpline is the whole answer to someone who may be in crisis, or whom
  // it went to in the last hour (as in listen.ts, they get it again when due): anyone else who waited still gets the rest line.
  if (said.some(heard => !helped.includes(heard.user!.id))) await restLine(ctx, place, Date.now(), false);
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

/**
 * A helpline line that Discord or camel said to wait on: the `crisis` timer tries again for this long (every 30 seconds,
 * once the first try is told to wait too: core's own retry). Its first try is due long ago, so it comes at the next alarm
 * and before every older due timer (core runs them oldest first, about 50 an alarm): a backlog never holds the line back.
 */
const CRISIS_FIRST = new Date(0);
const CRISIS_GIVE_UP_MS = 10 * MINUTE;
/** In a raid, the people with crisis words get one combined line about this often (a post in the channel, not a reply each). */
const RAID_LINE_MS = 30_000;
/** The most people one channel's crisis timer holds: the line is a post everyone in the channel sees, so a raid of thousands needs no more. */
const CRISIS_PEOPLE_MAX = 200;

/** The helpline line's words, and how soon the same person gets it again. */
export interface Helpline { text: string; again: number }
/** After the character's own answer: small grey text, once an hour. */
const AFTER_ANSWER: Helpline = { text: SAY.crisisAfter, again: HOUR };
/** While the person's message waits for room (the answer may be minutes away): normal text, once an hour. */
const BEFORE_ANSWER: Helpline = { text: SAY.crisis, again: HOUR };
/**
 * When no answer can come (resting, a turn that fails or never starts) the line is the whole answer: normal text, and
 * a person who writes again gets it again after 10 minutes, never just the rest line or a 💤.
 */
export const NO_ANSWER: Helpline = { text: SAY.crisis, again: 10 * MINUTE };

/** Whether the helpline line went to this person in the last hour (their `crisis_at`), or is owed them (a DM's told to wait). */
export async function helpedLately(ctx: Ctx, guild: string, user: string, now: number): Promise<boolean> {
  return (await helpedAmong(ctx, guild, [user], now)).length > 0;
}

/** Who of `people` the helpline line went to in the last hour, or is owed (`crisis_owed`): they get it again when due. */
async function helpedAmong(ctx: Ctx, guild: string, people: readonly string[], now: number): Promise<string[]> {
  const rows = await peopleRows(ctx, guild, people);
  return people.filter(user => { const row = rows.find(each => each.user_id === user); return (row?.crisis_at ?? 0) > now - HOUR || row?.crisis_owed === 1; });
}

/** Who of `people` the helpline line is due to: nobody told them since `cutoff`. */
async function owed(ctx: Ctx, guild: string, people: readonly string[], cutoff: number): Promise<string[]> {
  const rows = await peopleRows(ctx, guild, people);
  return people.filter(user => (rows.find(row => row.user_id === user)?.crisis_at ?? 0) < cutoff);
}

/** Say the line to `due`. Only a line that went starts their hour and is logged ("crisis line sent" is what counts them). */
async function sendLine(ctx: Ctx, core: CharacterCore, guild: string, due: readonly string[], tell: Teller, text: string): Promise<boolean> {
  if (!(await tell(text))) return false;
  await markCrisis(ctx, guild, due, Date.now());
  core.log("crisis line sent");
  return true;
}

/**
 * The helpline line, once per person an hour, where they wrote (their DM in a DM; never a DM for a channel). When it
 * can't go because Discord or camel said wait, nothing is marked or logged, and a channel's line is sent again by a
 * timer. A timer can't post into a DM: there, the line is owed to the person (`crisis_owed`), and their next message gets it.
 */
export async function crisisLine(ctx: Ctx, core: CharacterCore, to: Pick<Convo, "guild_id" | "channel_id">, people: readonly string[], tell: Teller, how: Helpline): Promise<void> {
  const due = await owed(ctx, to.guild_id, people, Date.now() - how.again);
  if (!due.length || (await sendLine(ctx, core, to.guild_id, due, tell, how.text))) return;
  if (!to.guild_id) return oweCrisis(ctx, due, Date.now());
  await holdLine(ctx, core, to, due, CRISIS_FIRST);
}

/**
 * In a raid: the line for these people (their message waits behind a running turn) is not a reply to each of them, but the
 * channel's `crisis` timer, due in RAID_LINE_MS from its first, with everyone who writes meanwhile in it: one combined line.
 */
async function raidLine(ctx: Ctx, core: CharacterCore, to: Pick<Convo, "guild_id" | "channel_id">, people: readonly string[]): Promise<void> {
  const due = await owed(ctx, to.guild_id, people, Date.now() - BEFORE_ANSWER.again);
  if (due.length) await holdLine(ctx, core, to, due, new Date(Date.now() + RAID_LINE_MS));
}

/**
 * Give the channel's `crisis` timer these people to send the line to. The channel has one timer: whoever it already waits to
 * send the line to stays, it keeps its earliest start, and its due time (a timer in core's 30-second retry is not pulled
 * back to now by every failed send); a new one is due at `first`.
 */
async function holdLine(ctx: Ctx, core: CharacterCore, to: Pick<Convo, "guild_id" | "channel_id">, due: readonly string[], first: Date): Promise<void> {
  const [row] = await ctx.sql.query<{ data: string | null; due: number }>(
    "select data, due from core_timers where module = ? and guild = ? and kind = 'crisis' and key = ?", core.id, to.guild_id, to.channel_id);
  const earlier = jsonOf<{ people?: string[]; since?: number } | null>(row?.data ?? null, null);
  const people = [...new Set([...(earlier?.people ?? []), ...due])].slice(0, CRISIS_PEOPLE_MAX);
  const data = { people, since: Math.min(earlier?.since ?? Infinity, Date.now()) };
  await core.timers.set({ guild: to.guild_id, kind: "crisis", key: to.channel_id, when: row ? new Date(row.due) : first, sooner: true, data });
}

/** The `crisis` timer: a line that was told to wait is posted in the channel, until it goes, or CRISIS_GIVE_UP_MS. */
export async function crisisTimer(timer: Timer, ctx: Ctx, core: CharacterCore): Promise<void> {
  const { people = [], since = 0 } = (timer.data ?? {}) as { people?: string[]; since?: number };
  // Whoever got the line meanwhile (they wrote again, and it went) is not owed it again.
  const due = await owed(ctx, timer.guild, people, since);
  if (!due.length) return;
  if (Date.now() - since > CRISIS_GIVE_UP_MS) {
    core.log(`a crisis line in ${timer.key} could not be sent for ${CRISIS_GIVE_UP_MS / MINUTE} minutes: given up`);
    return;
  }
  const post: Teller = async text => {
    const posted = await core.post({ guild: timer.guild, channel: timer.key, purpose: "chat" }, text);
    // Still told to wait: this run is undone, and core runs the timer again in 30 seconds without counting a failure.
    if (!posted.ok && posted.problem === "busy") throw new Error(`Discord or camel said slow down, so the crisis line waits: ${posted.text}`);
    return posted.ok;
  };
  await sendLine(ctx, core, timer.guild, due, post, SAY.crisis);
}

/** Text that pings nobody: user, role and channel mentions, @everyone and @here broken with a zero-width space. */
export const harmless = (text: string) => text.replace(/<@/g, "<@​").replace(/@(everyone|here)/g, "@​$1");
