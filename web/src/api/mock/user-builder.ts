import { answerValue, type AssistantChatMessage, type AssistantPart, type ChatInput, type ChatMessage, type InputAnswer, type InputValue, type ToolPart, type UserChatMessage } from "@camelai/run/chat";
import { findMentions } from "@/lib/mentions";
import type { BuilderChat, BuilderSnapshot } from "../contract";
import { COMMANDS } from "./commands";
import { fast, KIND_FEATURES, type MockBot, type MockState, type MockTurn, save, sourceFor } from "./db";

/**
 * A pretend camel-builder: the person's one chat about all their bots, as the real one streams it (docs/builder.md).
 * Its tools reach the chat as `bot__<tool>` with a `bot` argument, and each result starts with `bot: {id, name}`;
 * camelRun's file tools (read, edit) and `ask_user` are bare. Which bot a message is about: the one it @mentions, else
 * the one the person is viewing when that's the open one (or none is open), else it asks "Which bot?" (a question
 * input). "publish" asks for an approval (publish_bot), and "my own app" or "token" for a bot token (a url input).
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const speed = () => (fast() ? 0.15 : 1);
const ALL = "All bots";

type Part = MockTurn["parts"][number];
type Release = (id: string) => Promise<{ version: number }>;

/** A result as camel-builder's tools give it: JSON that starts with the bot. */
const about = (entry: MockBot, rest: Record<string, unknown> = {}) => JSON.stringify({ bot: { id: entry.bot.id, name: entry.bot.name }, ...rest });

/** The person's chat, made from the bots' own builder turns (as the classic UI recorded them), oldest first. */
function seedChat(state: MockState): MockTurn[] {
  const turns = state.bots.flatMap((entry) =>
    entry.turns.map((turn, index): MockTurn => ({
      id: `${entry.bot.id}-${index}`,
      user: `@${entry.bot.name} ${turn.user}`,
      at: turn.at,
      parts: [
        { name: "bot__open_bot", args: { bot: entry.bot.name }, result: about(entry, { files: ["bot.ts", "commands.json", "helpers.ts"] }) },
        ...turn.steps.map((step): Part => (["read", "edit", "write"].includes(step.name) ? step : { name: `bot__${step.name}`, args: { bot: entry.bot.name, ...step.args }, result: about(entry, safe(step.result)) })),
      ],
      reply: turn.reply.replace(new RegExp(`^${entry.bot.name}\\b`), `@${entry.bot.name}`),
    })),
  );
  return turns.sort((a, b) => a.at - b.at);
}
function safe(text: string): Record<string, unknown> {
  try {
    const value = JSON.parse(text) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** The bot of the newest of camel-builder's own calls (its result names it), or null. */
function lastBot(turns: MockTurn[]): string | null {
  for (const turn of [...turns].reverse())
    for (const part of [...turn.parts].reverse()) {
      const id = (safe(part.result).bot as { id?: unknown } | undefined)?.id;
      if (part.name.startsWith("bot__") && typeof id === "string") return id;
    }
  return null;
}

function userMessage(id: string, text: string, at: number, viewing?: string, status: UserChatMessage["status"] = "sent"): UserChatMessage {
  return { id, role: "user", parts: [{ type: "text", id: `${id}-t`, text, streaming: false }], text, createdAt: at, status, ...(viewing ? { metadata: { viewing } } : {}) };
}
function tool(id: string, part: Pick<Part, "name" | "args"> & Partial<Part>, state: ToolPart["state"], input?: ChatInput): ToolPart {
  const result = part.result;
  return {
    type: "tool", id, name: part.name, args: part.args, state,
    ...(result !== undefined ? { result: { text: result, content: [{ type: "text", text: result }], data: safe(result) } } : {}),
    ...(input ? { input } : {}),
  };
}
function assistant(turn: MockTurn, streaming = false): AssistantChatMessage {
  const parts: AssistantPart[] = turn.parts.map((part, index) => tool(`${turn.id}-p${index}`, part, part.error ? "error" : "done"));
  if (turn.reply) parts.push({ type: "text", id: `${turn.id}-text`, text: turn.reply, streaming: false });
  return { id: `${turn.id}-a`, role: "assistant", parts, createdAt: turn.at + 1, streaming, stopReason: "stop" };
}
function history(turns: MockTurn[]): ChatMessage[] {
  return turns.flatMap((turn) => [userMessage(turn.id, turn.user, turn.at, turn.viewing), assistant(turn)]);
}

export function mockUserBuilder(state: MockState, release: Release): BuilderChat {
  state.chat ??= seedChat(state);
  state.openBot ??= lastBot(state.chat);
  save(state);
  const turns = state.chat;
  const listeners = new Set<() => void>();
  let snapshot: BuilderSnapshot = { loaded: true, status: "ready", messages: history(turns), inputs: [], error: null, hasOlder: false, connected: true, agentId: "agent_camel_builder" };
  let stopped = false;
  // Messages wait for the turn before them, as camelRun queues them.
  let queue: Promise<void> = Promise.resolve();
  // The input the turn waits on, and how it goes on once answered.
  let waiting: { input: ChatInput; resume: (answer: InputAnswer) => void } | null = null;

  const set = (patch: Partial<BuilderSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const bots = () => state.bots;
  const byName = (name: string) => bots().find((entry) => entry.bot.name.toLowerCase() === name.replace(/^@/, "").toLowerCase());
  const byId = (id?: string | null) => (id ? bots().find((entry) => entry.bot.id === id) : undefined);

  async function turn(id: string, text: string, viewing: string | undefined) {
    stopped = false;
    const at = Date.now();
    set({ status: "submitted", messages: [...snapshot.messages, userMessage(id, text, at, viewing, "sending")] });
    await wait(250 * speed());
    set({ messages: snapshot.messages.map((message) => (message.id === id ? userMessage(id, text, at, viewing) : message)) });
    await wait(400 * speed());

    const record: MockTurn = { id, user: text, at, viewing, parts: [], reply: "" };
    const live: AssistantChatMessage = { id: `${id}-a`, role: "assistant", parts: [], createdAt: Date.now(), streaming: true };
    const show = (extra: ToolPart[] = []) => {
      const done = record.parts.map((part, index) => tool(`${id}-p${index}`, part, part.error ? "error" : "done"));
      const message = { ...live, parts: [...done, ...extra] };
      set({ status: "streaming", messages: [...snapshot.messages.filter((entry) => entry.id !== live.id), message] });
    };
    const step = async (part: Part, ms: number) => {
      show([tool(`${id}-p${record.parts.length}`, part, "running")]);
      await wait(ms * speed());
      record.parts.push(part);
      show();
    };
    // A call that waits on the person: the turn stops at it until it's answered (or a new message cancels it).
    const ask = (part: Pick<Part, "name" | "args">, input: Omit<ChatInput, "id" | "agent" | "requestId" | "toolCallId" | "responders" | "state" | "createdAt" | "expiresAt" | "answering">) =>
      new Promise<InputAnswer>((resume) => {
        const callId = `${id}-p${record.parts.length}`;
        const full: ChatInput = {
          ...input, id: `in_${callId}`, agent: "agent_camel_builder", requestId: id, toolCallId: callId, responders: {}, state: "pending",
          createdAt: Date.now(), expiresAt: Date.now() + 86_400_000, answering: false,
        };
        waiting = { input: full, resume };
        show([tool(callId, part, "input_required", full)]);
        set({ status: "input_required", inputs: [full] });
      });

    // Which bot.
    const mention = findMentions(text, bots().map((entry) => entry.bot.name))[0];
    let targets: MockBot[] = [];
    if (mention) targets = [byName(mention.name)!];
    else if (bots().length === 1) targets = [bots()[0]];
    else if (viewing && (!state.openBot || viewing === state.openBot || !byId(state.openBot))) targets = [byId(viewing)!].filter(Boolean);
    else if (!viewing && byId(state.openBot)) targets = [byId(state.openBot)!];
    if (!targets.length && bots().length) {
      const likely = [byId(state.openBot), byId(viewing), ...bots()].filter((entry, index, list): entry is MockBot => !!entry && list.indexOf(entry) === index).slice(0, 3);
      const part = { name: "ask_user", args: { questions: [{ question: "Which bot?" }] } };
      const answer = await ask(part, {
        kind: "question", message: "Which bot?",
        detail: { questions: [{ question: "Which bot?", header: "Bot", options: [...likely.map((entry) => ({ label: entry.bot.name, description: entry.bot.description })), { label: ALL, description: "One change per bot" }], multiSelect: false, allowOther: true }] },
      });
      if (answer.action !== "accept") {
        record.parts.push({ ...part, result: answer.action === "cancel" ? "Not answered: the user sent a new message instead" : "The user declined to answer", error: true });
        return finish(record, answer.action === "cancel" ? "" : "OK. Tell me which bot when you're ready.");
      }
      const picked = (answer.content as { answers?: Record<string, unknown> } | undefined)?.answers?.["Which bot?"];
      const label = Array.isArray(picked) ? String(picked[0]) : String(picked ?? "");
      record.parts.push({ ...part, result: JSON.stringify({ answers: { "Which bot?": label } }) });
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
      if (/\bpublish\b/i.test(text)) replies.push(await publish(target));
      else if (/\btoken\b|\bown (discord )?app\b/i.test(text)) replies.push(await token(target));
      else replies.push(await build(target, text));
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
      if (stopped) return "";
      await step({ name: "edit", args: { path: "/bot/bot.ts" }, result: "ok" }, 900);
      if (stopped) return "";
      await step({ name: "bot__check", args: { bot: name }, result: about(target, { ok: true, checks: 3, problems: [] }) }, 700);
      await step({ name: "bot__preview", args: { bot: name, kind: "command", command: tryCommand }, result: about(target, { outcome: { ok: true }, actions: [] }) }, 600);
      // The code changes when the save lands, as the real builder's would.
      target.commands = commands;
      target.files = sourceFor(name, commands);
      target.bot.updatedAt = Date.now();
      target.bot.draftChanged = target.bot.releasedVersion !== null;
      save(state);
      await step({ name: "bot__save", args: { bot: name }, result: about(target, { ok: true, saved: true }) }, 450);
      if (first && next) return `@${name} is ready to try. It has **/${next}**: ${COMMANDS[next]?.spec.description.toLowerCase()}. Try it on the right.`;
      if (next) return `Done: @${name} has **/${next}** now (${COMMANDS[next]?.spec.description.toLowerCase()}). Everything else works as before.`;
      return `Updated @${name} as you asked ("${asked.slice(0, 60)}${asked.length > 60 ? "…" : ""}"). All checks still pass.`;
    }

    async function publish(target: MockBot) {
      const part = { name: "bot__publish_bot", args: { bot: target.bot.id } };
      const answer = await ask(part, {
        kind: "approval", message: `Publish ${target.bot.name}?`,
        detail: { tool: "bot__publish_bot", source: "bot", reason: "Publishing puts the changes live in Discord", arguments: { bot: target.bot.id } },
      });
      if (answer.action !== "accept") {
        record.parts.push({ ...part, result: answer.action === "cancel" ? "Not answered: the user sent a new message instead" : "The user declined to run this tool", error: true });
        return answer.action === "cancel" ? "" : `OK, @${target.bot.name} isn't published.`;
      }
      try {
        const version = await release(target.bot.id);
        record.parts.push({ ...part, result: about(target, { version: version.version, unsavedDraft: false }) });
        return `Published @${target.bot.name} v${version.version}.`;
      } catch (error) {
        record.parts.push({ ...part, result: (error as Error).message, error: true });
        return `I couldn't publish @${target.bot.name}: ${(error as Error).message}`;
      }
    }

    async function token(target: MockBot) {
      const request = `req_${Math.random().toString(36).slice(2, 10)}`;
      const part = { name: "bot__request_bot_token", args: { bot: target.bot.name } };
      const answer = await ask(part, {
        kind: "url", message: "Connect your Discord app",
        detail: { url: `${window.location.origin}/connect/${request}`, origin: window.location.origin },
      });
      const done = answer.action === "accept";
      record.parts.push({ ...part, result: about(target, done ? { done: false, reason: "No token was added" } : { done: false, reason: answer.action === "cancel" ? "Not answered" : "declined" }), error: !done });
      return done ? "No token came through. Want to try again?" : `OK, @${target.bot.name} stays on Camel's app.`;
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

  const respond = (target: ChatInput | string, answer: InputAnswer) => {
    const id = typeof target === "string" ? target : target.id;
    if (!waiting || waiting.input.id !== id) return;
    const { resume } = waiting;
    waiting = null;
    set({ status: "streaming", inputs: [] });
    resume(answer);
  };

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(text, options) {
      const id = `u${Date.now()}${Math.random().toString(36).slice(2, 5)}`;
      // A new message cancels what the agent waits on.
      if (waiting) respond(waiting.input, { action: "cancel" });
      queue = queue.then(() => turn(id, text, options?.data?.viewing));
      return { id };
    },
    async answer(input, value: InputValue | InputAnswer) {
      const asked = typeof input === "string" ? waiting?.input : input;
      if (!asked) return;
      // As the chat client does: a plain value becomes the answer its kind takes.
      respond(input, typeof value === "object" && value !== null && "action" in value ? (value as InputAnswer) : answerValue(asked, value as InputValue));
    },
    async decline(input) {
      respond(input, { action: "decline" });
    },
    loadOlder: async () => false,
    async stop() {
      stopped = true;
      if (waiting) respond(waiting.input, { action: "cancel" });
    },
    destroy() {
      listeners.clear();
    },
  };
}
