import { answerValue, type AssistantChatMessage, type AssistantPart, type ChatError, type ChatInput, type ChatMessage, type InputAnswer, type InputValue, type ToolPart, type UserChatMessage } from "@camelai/run/chat";
import { mockCredits } from "./made-with";
import { emojiPicture } from "@/lib/image";
import { attachedBlock } from "@shared/attached";
import { ABORTED, declinedAnswer, declinedCall, SUPERSEDED } from "@/lib/inputs";
import { otherLooks } from "@/lib/look-shown";
import { MAX_MESSAGE } from "@/lib/kickoff";
import { findMentions } from "@/lib/mentions";
import { setupReady, stepStatuses } from "@/pages/discord/bot/page/in-discord/logic";
import type { Api, BuilderChat, BuilderSnapshot } from "../contract";
import type { BuilderState, PreviewRequest, PreviewRun, ProfilePatch, ServerIdentity } from "../types";
import { COMMANDS } from "./commands";
import { fast, KIND_FEATURES, ME, type MockBot, type MockState, type MockTurn, save, sourceFor } from "./db";
import { mockPageFile } from "./pages";

/**
 * A pretend camel-builder: the person's one chat about all their bots, as camelRun's chat client shows the real one
 * (docs/builder.md). Its tools reach the chat as `bot__<tool>` with a `bot` argument, and each result starts with
 * `bot: {id, name}`; camelRun's file tools (read, edit) and `ask_user` are bare. Which bot a message is about: the last
 * one it @mentions, else the one being viewed when that's the open one (or none is open), else it asks "Which bot?" (a
 * question input). "publish" asks for an approval (publish_bot), "look" for one of its look (set_bot_profile, Camel's
 * app only) and "my own app" or "token" for a bot token (a url
 * input at /connect/<id>), as camelRun asks: answering marks the input `answering` until it's settled, a failed answer
 * leaves it pending with its error, and closed calls get camelRun's own words (`lib/inputs.ts`).
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const speed = () => (fast() ? 0.15 : 1);
const ALL = "All bots";
const WHICH = "Which bot?";
const MOCK_APPROVAL = "Please do that.";
const AGENT = "agent_camel_builder";

type Part = MockTurn["parts"][number];
/** What the approved tools do, through the mock API. */
export interface MockActions {
  invite: Api["invite"];
  release: (id: string, version?: number) => Promise<{ version: number }>;
  rollback: (id: string, version: number) => Promise<{ version: number }>;
  remove: (id: string) => Promise<void>;
  /** Its look in Discord on Camel's app (set_bot_profile); null removes it (`clear`). */
  look: (id: string, patch: ProfilePatch | null) => Promise<Record<string, unknown>>;
  /** A preview of the builder's, in the bot's test channel: its draft's `commands`. */
  preview: (id: string, request: PreviewRequest, commands: readonly string[]) => Promise<PreviewRun>;
  /** What the person tried in test channels since the builder was last told: the block that leads their message. */
  news: () => string | null;
  /** The camel team's messages waiting for the person, taken (once) to lead their message, as blocks; or null. */
  team: () => string | null;
  template?: (text: string, viewing?: string) => string | null;
}

/** Answers that fail before reaching the agent, to try a card's error (`?mockAnswer=fail`, or tests). */
let failing = 0;
export const failNextAnswers = (count: number) => {
  failing = count;
};

/** Sends that never start, as when the app could not be reached, to try what the sender says then (`?mockSend=fail`, or tests). */
let failingSends = 0;
export const failNextSends = (count: number) => {
  failingSends = count;
};

/** Token requests a call waits on (`/connect/<id>`): answering one goes on with its call. */
const tokenWaits = new Map<string, () => void>();
export const tokenWaiting = (id: string) => tokenWaits.has(id);
/** A token request camel-builder waits on in a Discord DM (`?mock=dm-token`): answering it goes on there, not here. */
export const waitInDm = (id: string) => tokenWaits.set(id, () => {});
/**
 * The server answers the url input itself once the token is in (`POST /api/builder/token-requests/{id}`): false when
 * that fails (a failing answer, as `failNextAnswers` sets), and the page answers it instead.
 */
/** `?mockOutOfAi`: camel-builder's free AI is used up, until the mock holds credits. */
const outOfFreeAi = () => typeof window !== "undefined" && new URLSearchParams(window.location.search).has("mockOutOfAi") && (mockCredits()?.balance ?? 0) <= 0;
const freeAiUsed = (): ChatError => {
  const midnight = new Date();
  midnight.setUTCHours(24, 0, 0, 0);
  const hours = Math.ceil((midnight.getTime() - Date.now()) / 3_600_000);
  return { code: "free_ai_used", message: `camel-builder's free AI for today is used up. It comes back at midnight UTC (${hours <= 1 ? "in about an hour" : `in ${hours} hours`}), or buy credits to keep going.`, status: 429 };
};

export function answerTokenRequest(id: string): boolean {
  const resume = tokenWaits.get(id);
  if (!resume) return false;
  if (failing > 0) {
    failing--;
    return false;
  }
  tokenWaits.delete(id);
  resume();
  return true;
}

/** The in-Discord setup cards waiting (request_activity_setup), by bot: each goes on once it can open there. */
const activityWaits = new Map<string, () => void>();
/**
 * As the server does after the setup window's checks and saves (POST /api/apps/:app/refresh, PUT …/client-secret, the
 * first open): once the bot's own app can open its dashboard in Discord, its waiting card is answered.
 */
export const answerActivitySetup = (bot: string) => activityWaits.get(bot)?.();

/** What camel-builder is told of a bot's dashboard in Discord (the server's inDiscordBrief, in short). */
function inDiscordBrief(entry: MockBot, origin: string) {
  const app = entry.bot.app;
  if (!app) return { opens: true, app: "camelBot", nothingToSetUp: true, how: "Members press the App Launcher by the message box, pick camelBot, then Launch." };
  const activity = app.activity;
  const steps = stepStatuses(activity, false);
  return {
    opens: setupReady(activity), app: app.name, done: `${steps.filter((step) => step === "checked").length} of 4`, activities: activity?.on ? "on" : "off",
    clientSecret: !!activity?.clientSecret, redirect: activity?.redirect ?? "unknown", openedOnce: !!activity?.seen,
    setupUrl: `${origin}/bots/${entry.bot.id}?tab=dashboard&setup=discord`,
  };
}

/** The number of the version a release made, from its result's `version` ({version, …}). */
const made = (result: Record<string, unknown>) => (result.version as { version: number }).version;
/** A result as camel-builder's tools give it: JSON that starts with the bot. */
const about = (entry: MockBot, rest: Record<string, unknown> = {}) => JSON.stringify({ bot: { id: entry.bot.id, name: entry.bot.name }, ...rest });
const note = (since: number) => ({ answeredBy: ME.name, waited: `${Math.max(1, Math.round((Date.now() - since) / 1000))}s` });

/** The person's chat, made from the bots' seeded builder turns, oldest first. */
function seedChat(state: MockState): MockTurn[] {
  const turns = state.bots.flatMap((entry) =>
    entry.turns.map((turn, index): MockTurn => ({
      id: `${entry.bot.id}-${index}`,
      user: `@${entry.bot.name} ${turn.user}`,
      at: turn.at,
      parts: [
        { name: "bot__open_bot", args: { bot: entry.bot.name }, result: about(entry, { files: ["bot.ts", "commands.json", "helpers.ts"] }) },
        ...turn.steps.map((step): Part => (["read", "edit", "write"].includes(step.name) ? step : { name: `bot__${step.name}`, args: { bot: entry.bot.name, ...step.args }, result: about(entry, safe(step.result) ?? {}) })),
      ],
      reply: turn.reply.replace(new RegExp(`^${entry.bot.name}\\b`), `@${entry.bot.name}`),
    })),
  );
  // `?mockBuilderReply=<text>`: one more turn, camel-builder's own words (`{origin}` is this site's address), to try what its
  // links look like.
  const said = typeof window === "undefined" ? null : new URLSearchParams(window.location.search).get("mockBuilderReply");
  if (said) turns.push({ id: "mock-reply", user: "Where do I change that?", at: Date.now() - 1000, parts: [], reply: said.replaceAll("{origin}", window.location.origin) });
  return turns.sort((a, b) => a.at - b.at);
}
/** JSON text as the chat client parses it into `result.data`: an object, or undefined. */
function safe(text: string | undefined): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(text ?? "") as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** The bot of the newest of camel-builder's own calls (its result names it), or null. */
function lastBot(turns: MockTurn[]): string | null {
  for (const turn of [...turns].reverse())
    for (const part of [...turn.parts].reverse()) {
      const id = (safe(part.result)?.bot as { id?: unknown } | undefined)?.id;
      if (part.name.startsWith("bot__") && typeof id === "string") return id;
    }
  return null;
}

/** The chat's agent and its open bot, as `GET /api/builder` says them. */
export function mockBuilderState(state: MockState): BuilderState {
  return {
    endpoint: "/api/builder/chat", agentId: state.chat ? AGENT : null, openBot: state.openBot && state.bots.some((entry) => entry.bot.id === state.openBot) ? state.openBot : null,
    templateStart: (() => {
      const start = state.templateStarts?.findLast(start => start.bot && !start.delivered && state.bots.some(entry => entry.bot.id === start.bot));
      return start?.bot ? { id: start.id, bot: start.bot, slug: start.slug, picks: start.picks } : null;
    })(),
    teamMessages: (state.teamMessages ?? []).filter((message) => !message.delivered).map(({ delivered: _, ...message }) => message),
  };
}

function userMessage(id: string, text: string, at: number, viewing?: string, status: UserChatMessage["status"] = "sent"): UserChatMessage {
  return { id, role: "user", parts: [{ type: "text", id: `${id}-t`, text, streaming: false }], text, createdAt: at, status, ...(viewing ? { metadata: { viewing } } : {}) };
}
function tool(id: string, part: Pick<Part, "name" | "args"> & Partial<Part>, state: ToolPart["state"], input?: ChatInput): ToolPart {
  const result = part.result;
  const data = safe(result);
  return {
    type: "tool", id, name: part.name, args: part.args, state,
    ...(result !== undefined ? { result: { text: result, content: [{ type: "text", text: result }], ...(data ? { data } : {}) } } : {}),
    ...(input ? { input } : {}),
  };
}
/** A finished call as the chat shows it: the file a present_file call showed, else the call. */
function shown(id: string, part: Part): AssistantPart {
  if (part.file) return { type: "file", id, toolCallId: id, ...part.file };
  return tool(id, part, part.error ? "error" : "done");
}
/**
 * A picture camel-builder "drew" for a bot (an SVG standing in for draw_picture's JPEG): its emoji on a soft gradient,
 * square, or a wide banner.
 */
function drawing(emoji: string, banner: boolean): string {
  const [w, h] = banner ? [1536, 1024] : [1024, 1024];
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><defs><radialGradient id="g" cx="35%" cy="30%" r="85%"><stop offset="0" stop-color="#ffd6a5"/><stop offset=".55" stop-color="#f4978e"/><stop offset="1" stop-color="#7b5ea7"/></radialGradient></defs>`
    + `<rect width="${w}" height="${h}" fill="url(#g)"/><circle cx="${w / 2}" cy="${h / 2}" r="${h * 0.3}" fill="#fff" opacity=".22"/>`
    + `<text x="50%" y="54%" font-size="${h * 0.42}" text-anchor="middle" dominant-baseline="middle">${emoji}</text></svg>`;
  return `data:image/svg+xml,${encodeURIComponent(svg)}`;
}
function assistant(turn: MockTurn, streaming = false): AssistantChatMessage {
  const parts: AssistantPart[] = turn.parts.map((part, index) => shown(`${turn.id}-p${index}`, part));
  if (turn.reply) parts.push({ type: "text", id: `${turn.id}-text`, text: turn.reply, streaming: false });
  return { id: `${turn.id}-a`, role: "assistant", parts, createdAt: turn.at + 1, streaming, stopReason: "stop" };
}
function history(turns: MockTurn[]): ChatMessage[] {
  return turns.flatMap((turn) => [userMessage(turn.id, turn.user, turn.at, turn.viewing), assistant(turn)]);
}

/** What a call that waited gets back: the person's answer, or why it closed. */
type Settled = { answer: InputAnswer; closed?: undefined } | { closed: string; answer?: undefined };

export function mockUserBuilder(state: MockState, actions: MockActions): BuilderChat {
  state.chat ??= seedChat(state);
  state.openBot ??= lastBot(state.chat);
  state.tokenRequests ??= [];
  save(state);
  const turns = state.chat;
  const listeners = new Set<() => void>();
  let snapshot: BuilderSnapshot = { loaded: true, status: "ready", messages: history(turns), inputs: [], error: null, hasOlder: false, connected: true, agentId: AGENT };
  let stopped = false;
  // Its workspace's files, by path, for chat.fileUrl: what it drew (and showed) so far, kept with its turns, and a
  // picture the person "sent".
  const files = new Map<string, string>();
  for (const part of turns.flatMap((entry) => entry.parts)) if (part.file) files.set(part.file.path, part.file.url);
  // Messages wait for the turn before them, as camelRun queues them; they show at once, as "sending".
  let queue: Promise<void> = Promise.resolve();
  // The input the running turn waits on, its tool part, and how the turn goes on once it's settled.
  let waiting: { input: ChatInput; settle: (settled: Settled) => void } | null = null;

  // Messages still on their way stay last, after the turn that's running, as the chat client shows them.
  const sending = (message: ChatMessage) => message.role === "user" && message.status === "sending";
  const set = (patch: Partial<BuilderSnapshot>) => {
    if (patch.messages) patch = { ...patch, messages: [...patch.messages.filter((message) => !sending(message)), ...patch.messages.filter(sending)] };
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener();
  };
  /** The waiting input changed (answering, an error): on the snapshot and on its tool part. */
  const setInput = (input: ChatInput, patch: Partial<BuilderSnapshot> = {}) => {
    if (waiting) waiting = { ...waiting, input };
    set({
      ...patch,
      inputs: [input],
      messages: snapshot.messages.map((message) =>
        message.role !== "assistant" ? message : { ...message, parts: message.parts.map((part) => (part.type === "tool" && part.input?.id === input.id ? { ...part, input } : part)) },
      ),
    });
  };
  const bots = () => state.bots;
  const byName = (name: string) => bots().find((entry) => entry.bot.name.toLowerCase() === name.replace(/^@/, "").toLowerCase());
  const byId = (id?: string | null) => (id ? bots().find((entry) => entry.bot.id === id) : undefined);

  async function turn(id: string, text: string, viewing: string | undefined, at: number, attached = "") {
    stopped = false;
    // As the server sends it: led by the camel team's messages waiting, and what the person tried in test channels since;
    // the files attached after the person's words.
    const lead = [actions.template?.(text, viewing), actions.team(), actions.news()].filter(Boolean).join("\n\n");
    const sent = [lead, text, attached].filter(Boolean).join("\n\n");
    set({ status: "submitted", messages: snapshot.messages.map((message) => (message.id === id ? userMessage(id, sent, at, viewing) : message)) });
    await wait(400 * speed());

    const record: MockTurn = { id, user: sent, at, viewing, parts: [], reply: "" };
    const live: AssistantChatMessage = { id: `${id}-a`, role: "assistant", parts: [], createdAt: Date.now(), streaming: true };
    const show = (extra: ToolPart[] = []) => {
      const done = record.parts.map((part, index) => shown(`${id}-p${index}`, part));
      const message = { ...live, parts: [...done, ...extra] };
      set({ status: "streaming", messages: [...snapshot.messages.filter((entry) => entry.id !== live.id), message] });
    };
    const step = async (part: Part, ms: number) => {
      show([tool(`${id}-p${record.parts.length}`, part, "running")]);
      await wait(ms * speed());
      record.parts.push(part);
      show();
    };
    // A call that waits on the person: the turn stops at it until it's answered, or closed (a new message, stop).
    const ask = (part: Pick<Part, "name" | "args">, input: Pick<ChatInput, "kind" | "message" | "detail">) =>
      new Promise<Settled>((settle) => {
        const callId = `${id}-p${record.parts.length}`;
        const full: ChatInput = {
          ...input, id: `in_${callId}`, agent: AGENT, requestId: id, toolCallId: callId, responders: { audience: [ME.id] }, state: "pending",
          createdAt: Date.now(), expiresAt: Date.now() + 86_400_000, answering: false,
        };
        waiting = { input: full, settle };
        show([tool(callId, part, "input_required", full)]);
        set({ status: "input_required", inputs: [full] });
      });

    // `?mockApproval=<tool>&mockArgs=<json>`: a card for that tool waiting on the person (answering accepts: the call "runs").
    if (text === MOCK_APPROVAL) {
      const params = new URLSearchParams(window.location.search);
      const args = safe(params.get("mockArgs") ?? "") ?? {};
      const target = byId(String(args.bot ?? "")) ?? byName(String(args.bot ?? "")) ?? bots()[0];
      const tool = params.get("mockApproval");
      const outcome = await approved(`bot__${tool}`, args, async () => {
        const bot = { id: target.bot.id, name: target.bot.name };
        if (tool === "invite_editor") {
          const { invite, expiresAt } = await actions.invite(bot.id, String(args.username ?? ""));
          return { bot, username: invite.username, card: invite.id, link: "shown on the card", expiresAt };
        }
        return { bot, done: true };
      }, { done: () => "Done.", declined: "OK, nothing changed.", failed: "That didn't work" });
      return outcome === null ? undefined : finish(record, outcome);
    }
    // Which bot: the last one it mentions, else the one being viewed when it's the one open (or none is), else ask.
    const mention = findMentions(text, bots().map((entry) => entry.bot.name)).at(-1);
    let targets: MockBot[] = [];
    if (mention) targets = [byName(mention.name)!];
    else if (bots().length === 1) targets = [bots()[0]];
    else if (viewing && byId(viewing) && (!state.openBot || viewing === state.openBot || !byId(state.openBot))) targets = [byId(viewing)!];
    else if (!viewing && byId(state.openBot)) targets = [byId(state.openBot)!];
    if (!targets.length && bots().length) {
      const likely = [byId(state.openBot), byId(viewing), ...bots()].filter((entry, index, list): entry is MockBot => !!entry && list.indexOf(entry) === index).slice(0, 3);
      const questions = [{ question: WHICH, header: "Bot", options: [...likely.map((entry) => ({ label: entry.bot.name, description: entry.bot.description })), { label: ALL, description: "One change per bot" }], multiSelect: false, allowOther: true }];
      const part = { name: "ask_user", args: { questions } };
      const since = Date.now();
      const settled = await ask(part, { kind: "question", message: WHICH, detail: { questions } });
      if (settled.closed !== undefined) {
        record.parts.push({ ...part, result: settled.closed, error: true });
        return finish(record, "");
      }
      if (settled.answer.action !== "accept") {
        record.parts.push({ ...part, result: declinedAnswer(note(since)), error: true });
        return finish(record, "OK. Tell me which bot when you're ready.");
      }
      const answers = (settled.answer.content as { answers?: Record<string, unknown> } | undefined)?.answers ?? {};
      record.parts.push({ ...part, result: JSON.stringify({ answers, ...note(since) }) });
      const picked = answers[WHICH];
      const label = Array.isArray(picked) ? String(picked[0]) : String(picked ?? "");
      targets = label === ALL ? [...bots()] : [byName(label)].filter((entry): entry is MockBot => !!entry);
      if (!targets.length) return finish(record, `I don't know a bot called ${label}. Which one did you mean?`);
    }
    if (!targets.length) return finish(record, "You don't have a bot yet. Tell me what one should do, and I'll make it.");

    const replies: string[] = [];
    for (const target of targets) {
      if (stopped) break;
      if (state.openBot !== target.bot.id) {
        await step({ name: "bot__open_bot", args: { bot: target.bot.name }, result: about(target, { files: Object.keys(target.files) }) }, 450);
        state.openBot = target.bot.id;
        save(state);
      }
      const version = Number(/\bv(\d+)\b/i.exec(text)?.[1]) || undefined;
      // "remove it from #dice-tower": out of that one channel.
      const leaving = /\b(remove|take)\b/i.test(text) ? target.bot.bindings.find((binding) => text.includes(`#${binding.channelName}`)) : undefined;
      if (leaving) {
        const said = await uninstall(target, leaving);
        if (said === null) break;
        replies.push(said);
        continue;
      }
      // "delete it", "delete @mochi": the bot, not something in it ("delete the old command").
      const outcome = /\bdelete (it|this bot|the bot|@\S+)/i.test(text)
        ? await remove(target)
        : /\b(roll ?back|go back)\b/i.test(text) && version
          ? await rollback(target, version)
          : /\bpublish\b/i.test(text)
            ? await publish(target, version)
            : /\bset (it )?up\b[^.]*\b(in|inside) discord\b/i.test(text)
              ? await activity(target)
            : /\btoken\b|\bown (discord )?app\b/i.test(text)
              ? await token(target)
              : /\bdraw\b/i.test(text)
                ? await draw(target, /\bbanner\b/i.test(text))
              : /\bsay (hi|hello)\b|\bhello post\b/i.test(text)
                ? await hello(target)
              : /\b(remove|clear)\b.*\blook\b/i.test(text) && !target.bot.app
                ? await unlook(target)
              : /\blook\b/i.test(text) && !target.bot.app
                ? await look(target)
                : await build(target, text);
      // Closed by a new message or stop: nothing more for this turn.
      if (outcome === null) break;
      replies.push(outcome);
    }
    return finish(record, stopped ? "" : replies.join("\n\n"));

    async function build(target: MockBot, asked: string) {
      const features = KIND_FEATURES[target.kind];
      const next = features.find((command) => !target.commands.includes(command));
      const commands = next ? [...target.commands, next] : target.commands;
      const first = target.commands.length === 0;
      const tryCommand = next ?? target.commands[0] ?? "help";
      const name = target.bot.name;
      await step({ name: "read", args: { path: "/bot/bot.ts" }, result: "ok" }, 400);
      if (stopped) return null;
      // A bot with no code yet gets it written; one with code, changed.
      await step({ name: first ? "write" : "edit", args: { path: "/bot/bot.ts" }, result: "ok" }, 900);
      if (stopped) return null;
      // Asked about its dashboard, it changes a page's file too, which puts "Open Leaderboard" under its reply.
      const pageFile = /\b(dashboard|page)\b/i.test(asked) ? await mockPageFile(target.bot.id, asked) : null;
      if (pageFile) {
        await step({ name: "edit", args: { path: pageFile }, result: "ok" }, 600);
        if (stopped) return null;
      }
      await step({ name: "bot__check", args: { bot: name }, result: about(target, { ok: true, checks: 3, problems: [] }) }, 700);
      // Tried in the bot's test channel, where the person sees it, marked as the builder's.
      const previewed = { name: "bot__preview", args: { bot: name, kind: "command", command: tryCommand } };
      show([tool(`${id}-p${record.parts.length}`, previewed, "running")]);
      const tried = await actions.preview(target.bot.id, { kind: "command", command: tryCommand, options: {} }, commands);
      await wait(300 * speed());
      record.parts.push({ ...previewed, result: about(target, { run: tried.seq, outcome: tried.outcome, actions: tried.actions }) });
      show();
      // The code changes when the save lands, as the real builder's would.
      target.commands = commands;
      target.files = sourceFor(name, commands);
      target.bot.updatedAt = Date.now();
      target.bot.draftChanged = target.bot.releasedVersion !== null;
      save(state);
      await step({ name: "bot__save", args: {}, result: about(target, { saved: true }) }, 450);
      if (first && next) return `@${name} is ready to try. It has **/${next}**: ${COMMANDS[next]?.spec.description.toLowerCase()}. Try it on the right.`;
      if (next) return `Done: @${name} has **/${next}** now (${COMMANDS[next]?.spec.description.toLowerCase()}). Everything else works as before.`;
      const words = asked.replace(/(^|\s)@\S+/g, " ").trim();
      return `Updated @${name} as you asked ("${words.slice(0, 60)}${words.length > 60 ? "…" : ""}"). All checks still pass.`;
    }

    /**
     * A call that waits for the person's approval, as camelRun asks before one (the call as it is, never the model's
     * words): it runs once they allow it. Its result, or why it didn't run; null when it was closed.
     */
    async function approved(name: string, args: Record<string, unknown>, run: () => Promise<Record<string, unknown>>, words: { done: (result: Record<string, unknown>) => string; declined: string; failed: string }) {
      const part = { name, args };
      const since = Date.now();
      const settled = await ask(part, {
        kind: "approval", message: `Allow ${name} to run?`,
        detail: { tool: name, source: "bot", arguments: args, argumentsHash: `h${JSON.stringify(args).length}${Date.now().toString(36)}` },
      });
      if (settled.closed !== undefined) {
        record.parts.push({ ...part, result: settled.closed, error: true });
        return null;
      }
      if (settled.answer.action !== "accept") {
        // With why, when it was given (as camelRun puts it in the call's result).
        const reason = (settled.answer.content as { reason?: unknown } | undefined)?.reason;
        record.parts.push({ ...part, result: declinedCall(note(since), typeof reason === "string" ? reason : undefined), error: true });
        return words.declined;
      }
      show([tool(`${id}-p${record.parts.length}`, part, "running")]);
      try {
        const result = await run();
        record.parts.push({ ...part, result: JSON.stringify(result) });
        show();
        return words.done(result);
      } catch (error) {
        record.parts.push({ ...part, result: (error as Error).message, error: true });
        show();
        return `${words.failed}: ${(error as Error).message}`;
      }
    }

    // Publish the saved code as a new version, or `version` (an earlier one) again.
    async function publish(target: MockBot, version?: number) {
      const name = target.bot.name;
      return approved(
        "bot__publish_bot",
        { bot: target.bot.id, ...(version ? { version } : {}) },
        // As the tool answers: the version itself ({version, …}), and whether the draft has changes since the last save.
        async () => JSON.parse(about(target, { version: await actions.release(target.bot.id, version), unsavedDraft: false })) as Record<string, unknown>,
        { done: (result) => (version ? `@${name} is on v${version} again.` : `Published @${name} v${made(result)}.`), declined: `OK, @${name} isn't published.`, failed: `I couldn't publish @${name}` },
      );
    }
    // As the tool answers: the channel it left, by name.
    async function uninstall(target: MockBot, binding: MockBot["bot"]["bindings"][number]) {
      const { id: bot, name } = target.bot;
      const { guildId: guild, guildName, channelId: channel, channelName } = binding;
      return approved(
        "bot__uninstall",
        { bot, guild, channel },
        async () => {
          await wait(300 * speed());
          target.bot.bindings = target.bot.bindings.filter((other) => other.channelId !== channel);
          target.bot.updatedAt = Date.now();
          save(state);
          return JSON.parse(about(target, { removed: { guild, guildName, channel, channelName } })) as Record<string, unknown>;
        },
        { done: () => `@${name} is out of #${channelName}.`, declined: `OK, @${name} stays in #${channelName}.`, failed: `I couldn't take @${name} out of #${channelName}` },
      );
    }
    async function rollback(target: MockBot, version: number) {
      const name = target.bot.name;
      return approved(
        "bot__rollback_bot",
        { bot: target.bot.id, version },
        async () => JSON.parse(about(target, { version: await actions.rollback(target.bot.id, version) })) as Record<string, unknown>,
        { done: (result) => `@${name} is back on v${version}'s code, as v${made(result)}.`, declined: `OK, @${name} stays as it is.`, failed: `I couldn't roll @${name} back` },
      );
    }
    // Its look in Discord on Camel's app: a name, an About me, and a picture (the attachment's stand-in: its emoji).
    async function look(target: MockBot) {
      const { id: bot, name } = target.bot;
      const displayName = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
      const bio = target.bot.description || `${displayName}, at your service.`;
      const path = "/workspace/picture.png";
      const picture = emojiPicture(target.bot.avatarEmoji, "#5865f2");
      files.set(path, picture);
      return approved(
        "bot__set_bot_profile",
        { bot, displayName, bio, avatar: path },
        async () => ({ bot: { id: bot, name }, ...(await actions.look(bot, { displayName, bio, avatar: picture })) }),
        {
          // As docs/builder.md asks: where it shows, naming the servers that show another bot's look (its result's).
          done: (result) => {
            const elsewhere = otherLooks((result as { servers?: ServerIdentity[] }).servers ?? [], bot);
            return `Done: @${name}'s look is set. In its servers it shows as “${displayName}”${elsewhere ? `, except in ${elsewhere}` : ""}. DMs still show camelBot.`;
          },
          declined: `OK, @${name}'s look stays as it is.`,
          failed: `I couldn't change @${name}'s look`,
        },
      );
    }
    /**
     * "say hi": its hello (post_hello), a card that waits on the person: the offer and its words (a form: Post it or
     * Copy it; declined, Not now), as src/api/builder.ts asks it. The mock posts nowhere.
     */
    async function hello(target: MockBot) {
      const { id: bot, name } = target.bot;
      const where = target.bot.bindings.find((binding) => binding.channelId);
      if (!where?.channelId) return `@${name} isn't in a server yet. Add it to one first, then it can say hi there.`;
      const commands = target.commands.slice(0, 3);
      const words = commands.length
        ? [`Hi, I'm ${name}. Here's what I can do:`, ...commands.map((command) => `- /${name} ${command}${COMMANDS[command] ? ` · ${COMMANDS[command].spec.description}` : ""}`)].join("\n")
        : `Hi, I'm ${name}, the new bot here.`;
      const part = { name: "bot__post_hello", args: { bot } };
      const settled = await ask(part, {
        kind: "form",
        message: `${name} is live in ${where.guildName}. Want ${name} to say hi so your group knows it's there? It would post this in #${where.channelName}. Reply to change the words or the channel.\n\n${words}`,
        detail: { requestedSchema: { type: "object", properties: { hello: { type: "string", enum: ["post", "copy"] } }, required: ["hello"] } },
      });
      if (settled.closed !== undefined) {
        record.parts.push({ ...part, result: settled.closed, error: true });
        return null;
      }
      const choice = settled.answer.action === "accept" ? (settled.answer.content as { hello?: unknown } | undefined)?.hello : null;
      if (choice !== "post" && choice !== "copy") {
        record.parts.push({ ...part, result: JSON.stringify({ posted: false, reason: "Not now" }) });
        return `OK, @${name} won't say hi for now.`;
      }
      if (choice === "copy") {
        record.parts.push({ ...part, result: JSON.stringify({ posted: false, copied: true, channel: `#${where.channelName}`, text: words }) });
        return `It's copied. Paste it in #${where.channelName} whenever you like.`;
      }
      show([tool(`${id}-p${record.parts.length}`, part, "running")]);
      await wait(400 * speed());
      record.parts.push({ ...part, result: JSON.stringify({ posted: true, bot: { id: bot, name }, channel: `#${where.channelName}`, url: `https://discord.com/channels/${where.guildId}/${where.channelId}/${Date.now()}`, text: words }) });
      show();
      return `@${name} said hi in #${where.channelName}.`;
    }
    // Its look removed ("remove its look"): set_bot_profile with `clear`, behind its removal card.
    async function unlook(target: MockBot) {
      const { id: bot, name } = target.bot;
      return approved(
        "bot__set_bot_profile",
        { bot, clear: true },
        async () => ({ bot: { id: bot, name }, ...(await actions.look(bot, null)) }),
        { done: () => `Done: @${name}'s look is removed.`, declined: `OK, @${name} keeps its look.`, failed: `I couldn't remove @${name}'s look` },
      );
    }
    // A deleted bot answers {deleted: {id, name}}: it's no one's to name first any more.
    async function remove(target: MockBot) {
      const { id: bot, name } = target.bot;
      return approved(
        "bot__delete_bot",
        { bot },
        async () => {
          await actions.remove(bot);
          if (state.openBot === bot) state.openBot = null;
          return { deleted: { id: bot, name } };
        },
        { done: () => `Deleted ${name}.`, declined: `OK, @${name} stays.`, failed: `I couldn't delete @${name}` },
      );
    }

    /**
     * "draw": a picture (or a banner) drawn (draw_picture, into its workspace) and shown (present_file), then set behind
     * an approval: on its own app with set_app_pictures, on Camel's app with set_bot_profile.
     */
    async function draw(target: MockBot, banner: boolean) {
      const name = target.bot.name;
      const what = banner ? "banner" : "picture";
      const path = `/workspace/drawings/${id}-p${record.parts.length}-${what}.jpg`;
      const url = drawing(target.bot.avatarEmoji, banner);
      await step({ name: "bot__draw_picture", args: { prompt: `A friendly ${what} for ${name}`, kind: banner ? "banner" : "picture" }, result: JSON.stringify({ path, kind: banner ? "banner" : "picture", costUsd: 0.0132 }) }, 2400);
      if (stopped) return null;
      record.parts.push({ name: "present_file", args: { path }, result: JSON.stringify({ path }), file: { path, name: path.split("/").pop()!, contentType: "image/jpeg", url } });
      files.set(path, url);
      show();
      await wait(300 * speed());
      const own = target.bot.app;
      const field = banner ? "banner" : "avatar";
      return approved(
        own ? "bot__set_app_pictures" : "bot__set_bot_profile",
        { bot: target.bot.id, [field]: path },
        async () => {
          if (own) {
            const app = state.apps.find((entry) => entry.app.id === own.id);
            if (app) app.app = { ...app.app, [`${field}Url`]: url };
            if (!banner) target.bot.app = { ...own, avatarUrl: url };
          } else {
            const now = new Date().toISOString();
            target.profile = { displayName: target.profile?.displayName ?? null, bio: target.profile?.bio ?? null, avatarUrl: target.profile?.avatarUrl ?? null, bannerUrl: target.profile?.bannerUrl ?? null, [`${field}Url`]: url, updatedAt: now };
            // One picture (#161): set_bot_profile's picture is its picture in Camel too, as the server sets both.
            if (!banner) target.bot.picture = url;
          }
          save(state);
          return JSON.parse(about(target, { changed: [field] })) as Record<string, unknown>;
        },
        { done: () => `Done: @${name} has its new ${what} in Discord.`, declined: `OK, @${name} keeps its ${what}.`, failed: `I couldn't change @${name}'s ${what}` },
      );
    }

    /**
     * "set up its dashboard inside Discord": request_activity_setup, as src/api/builder.ts answers it. On camelBot, or on
     * an own app that already opens there, at once. Else its owner's card: a url input to the bot's Dashboard tab with
     * the setup open, answered once the setup's checks find it ready (`answerActivitySetup`), or declined.
     */
    async function activity(target: MockBot) {
      const { id: bot, name } = target.bot;
      const origin = window.location.origin;
      const part = { name: "bot__request_activity_setup", args: { bot } };
      if (!target.bot.app) {
        await step({ ...part, result: about(target, { done: true, onCamelsApp: true, nothingToSetUp: true, inDiscord: inDiscordBrief(target, origin) }) }, 300);
        return `Nothing to set up: @${name} is on camelBot, so its dashboard already opens inside Discord. Members press the App Launcher and pick camelBot.`;
      }
      if (setupReady(target.bot.app.activity)) {
        await step({ ...part, result: about(target, { done: true, already: true, inDiscord: inDiscordBrief(target, origin) }) }, 300);
        return `@${name}'s dashboard already opens inside Discord, as ${target.bot.app.name}.`;
      }
      activityWaits.set(bot, () => {
        if (waiting && setupReady(target.bot.app?.activity)) respond(waiting.input, { action: "accept" });
      });
      const settled = await ask(part, { kind: "url", message: `Put @${name}'s dashboard inside Discord`, detail: { url: `${origin}/bots/${bot}?tab=dashboard&setup=discord`, origin } });
      activityWaits.delete(bot);
      if (settled.closed !== undefined) {
        record.parts.push({ ...part, result: settled.closed, error: true });
        return null;
      }
      // Answered or not, the call reads where it stands again.
      const ready = setupReady(target.bot.app?.activity);
      record.parts.push({ ...part, result: about(target, { done: ready, ...(ready ? {} : { closed: true }), inDiscord: inDiscordBrief(target, origin) }) });
      show();
      if (!ready) return `OK, it can wait. The card above picks up where you stopped.`;
      return target.bot.app?.activity?.seen ? `Done: @${name}'s dashboard opens inside Discord now.` : `Done: @${name}'s dashboard can open inside Discord now. Open it once there, in a small server, to finish.`;
    }

    async function token(target: MockBot) {
      const request = `req${Math.random().toString(36).slice(2, 12)}`;
      state.tokenRequests!.push({ id: request, purpose: "connect", bot: { id: target.bot.id, name: target.bot.name }, app: null, state: "pending", expiresAt: Date.now() + 86_400_000 });
      save(state);
      const part = { name: "bot__request_bot_token", args: { bot: target.bot.name } };
      // The token card answers it from the server once the token is in (`answerTokenRequest`).
      tokenWaits.set(request, () => waiting && respond(waiting.input, { action: "accept" }));
      const settled = await ask(part, { kind: "url", message: `Connect your Discord app for @${target.bot.name}: add its bot token`, detail: { url: `${window.location.origin}/connect/${request}`, origin: window.location.origin } });
      tokenWaits.delete(request);
      if (settled.closed !== undefined) {
        record.parts.push({ ...part, result: settled.closed, error: true });
        return null;
      }
      // A url input that's declined doesn't fail the call: it runs again, and says no token came (src/api/builder.ts).
      if (settled.answer.action !== "accept") {
        record.parts.push({ ...part, result: about(target, { done: false, reason: "The person chose not to add a token now" }) });
        return `OK, @${target.bot.name} stays on Camel's app.`;
      }
      // The call runs again, and reads what came of the request.
      const row = state.tokenRequests!.find((entry) => entry.id === request);
      const app = row?.state === "done" ? state.apps.find((entry) => entry.app.id === row.app?.id)?.app : undefined;
      if (!app) {
        record.parts.push({ ...part, result: about(target, { done: false, reason: "No token was added" }) });
        return "No token came through. Want to try again?";
      }
      record.parts.push({
        ...part,
        result: about(target, { done: true, purpose: "connect", app: { id: app.id, name: app.name, status: app.status, messageContent: app.messageContent, requiresCodeGrant: false, installUrl: app.installUrl } }),
      });
      return `Connected **${app.name}**. Say the word and I'll move @${target.bot.name} onto it.`;
    }
  }

  async function finish(record: MockTurn, reply: string) {
    const words = reply.split(/(\s+)/);
    let written = "";
    const live = () => assistant({ ...record, reply: written }, true);
    for (let index = 0; index < words.length && !stopped; index += 3) {
      written += words.slice(index, index + 3).join("");
      set({ status: "streaming", messages: [...snapshot.messages.filter((entry) => entry.id !== `${record.id}-a`), live()] });
      await wait(30 * speed());
    }
    record.reply = stopped ? written : reply;
    const message = { ...assistant(record), ...(stopped ? { stopReason: "aborted" as const } : {}) };
    set({ status: "ready", inputs: [], messages: [...snapshot.messages.filter((entry) => entry.id !== `${record.id}-a`), message] });
    turns.push(record);
    save(state);
  }

  /** The waiting call goes on: answered, or closed. */
  const settle = (settled: Settled) => {
    if (!waiting) return;
    const { settle: go } = waiting;
    waiting = null;
    set({ status: "submitted", inputs: [] });
    go(settled);
  };
  function respond(target: ChatInput | string, answer: InputAnswer) {
    if (!waiting || waiting.input.id !== (typeof target === "string" ? target : target.id)) throw new Error("No such input is pending");
    settle({ answer });
  }

  if (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("mockApproval")) {
    const at = Date.now();
    snapshot = { ...snapshot, messages: [...snapshot.messages, userMessage("mock-approval", MOCK_APPROVAL, at, undefined, "sending")] };
    queue = queue.then(() => turn("mock-approval", MOCK_APPROVAL, undefined, at));
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(text, options) {
      if (!text.trim()) throw new Error("Send some text");
      // A send that never started is thrown, as the chat's own send throws it (api/builder-chat.ts).
      if (failingSends > 0) {
        failingSends--;
        throw new TypeError("Failed to fetch");
      }
      const id = `u${Date.now()}${Math.random().toString(36).slice(2, 5)}`;
      const at = Date.now();
      const viewing = options?.data?.viewing;
      // Too long: the server refuses it (413), and the chat client says so on the message.
      if (text.length > MAX_MESSAGE) {
        const error: ChatError = { code: "message_too_long", message: `A message is at most ${MAX_MESSAGE} characters`, status: 413 };
        set({ messages: [...snapshot.messages, { ...userMessage(id, text, at, viewing, "failed"), error }] });
        return { id };
      }
      // Refused as the server does (429 free_ai_used), and as the chat client reports it: on the message, not thrown.
      if (outOfFreeAi()) {
        set({ messages: [...snapshot.messages, { ...userMessage(id, text, at, viewing, "failed"), error: freeAiUsed() }] });
        return { id };
      }
      // A new message closes what the agent waits on.
      if (waiting) settle({ closed: SUPERSEDED });
      // Its files follow its words, as the server names them to camel-builder (src/shared/attached.ts).
      const files = options?.data?.files ?? [];
      const attached = attachedBlock(files.map((file) => ({ ...file, contentType: "", size: 0 })), true);
      set({ messages: [...snapshot.messages, userMessage(id, text, at, viewing, "sending")] });
      queue = queue.then(() => turn(id, text, viewing, at, attached));
      return { id };
    },
    async answer(target, value: InputValue | InputAnswer) {
      const input = waiting && waiting.input.id === (typeof target === "string" ? target : target.id) ? waiting.input : null;
      if (!input) throw new Error("No such input is pending");
      const answer = typeof value === "object" && value !== null && "action" in value ? (value as InputAnswer) : answerValue(input, value as InputValue);
      // On its way: it stays in the inputs, marked answering, until it's settled.
      setInput({ ...input, answering: true, error: undefined }, { status: "ready", error: null });
      await wait(150 * speed());
      if (failing > 0) {
        failing--;
        const error: ChatError = { code: "answer_failed", message: "Your answer didn't go through. Try again." };
        setInput({ ...input, answering: false, error }, { status: "input_required", error });
        return;
      }
      if (waiting?.input.id === input.id) settle({ answer });
    },
    async decline(target) {
      return this.answer(target, { action: "decline" });
    },
    async retry(messageId) {
      const message = snapshot.messages.find((entry) => entry.id === messageId);
      if (message?.role !== "user" || message.status !== "failed") return;
      if (outOfFreeAi()) return;
      const viewing = (message.metadata as { viewing?: string } | undefined)?.viewing;
      set({ messages: snapshot.messages.map((entry) => (entry.id === messageId ? userMessage(messageId, message.text, message.createdAt, viewing, "sending") : entry)) });
      queue = queue.then(() => turn(messageId, message.text, viewing, message.createdAt));
    },
    loadOlder: async () => false,
    async fileUrl(path) {
      const file = files.get(path);
      // As the chat's route refuses one: a ChatError, 404.
      if (!file) throw { code: "not_found", message: `${path}: no such file`, status: 404 };
      return file;
    },
    async stop() {
      stopped = true;
      if (waiting) settle({ closed: ABORTED });
    },
    destroy() {
      listeners.clear();
    },
  };
}
