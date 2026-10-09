import type { AssistantChatMessage, AssistantPart, ChatMessage, ToolPart, UserChatMessage } from "@camelai/run/chat";
import type { BuilderChat, BuilderSnapshot } from "../contract";
import { COMMANDS } from "./commands";
import { fast, KIND_FEATURES, type MockBot } from "./db";

/**
 * A pretend builder agent: a turn streams a few tool steps (read, write, check, try), changes the draft and
 * makes a new version, then writes its reply word by word. Same snapshot shape as `@camelai/run/chat`.
 */

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const speed = () => (fast() ? 0.15 : 1);

interface Plan { steps: Array<{ name: string; args: Record<string, unknown>; result: string; ms: number }>; reply: string; commands: string[] }

function plan(entry: MockBot, text: string): Plan {
  const features = KIND_FEATURES[entry.kind];
  const next = features.find((command) => !entry.commands.includes(command));
  const commands = next ? [...entry.commands, next] : entry.commands;
  const first = entry.commands.length === 0;
  const added = next ? `/${next}` : null;
  const tryCommand = next ?? entry.commands[0] ?? "help";
  const name = entry.bot.name;
  const reply = first
    ? `${name} is ready to try. It has **/${next}** — ${COMMANDS[next!]?.spec.description.toLowerCase()}.\n\nGive it a go on the right. When you like it, hit **Add to Discord**.`
    : added
      ? `Done — I added **${added}** (${COMMANDS[next!]?.spec.description.toLowerCase()}). Everything else works as before.\n\nTry it in the preview.`
      : `Updated the wording as you asked ("${text.slice(0, 60)}${text.length > 60 ? "…" : ""}"). All checks still pass.`;
  return {
    commands,
    reply,
    steps: [
      { name: "read", args: { path: "/bot/bot.ts" }, result: "ok", ms: 450 },
      { name: "edit", args: { path: "/bot/bot.ts" }, result: "ok", ms: 1100 },
      { name: "check", args: {}, result: JSON.stringify({ ok: true, checks: 3 }), ms: 800 },
      { name: "preview", args: { kind: "command", command: tryCommand }, result: JSON.stringify({ ok: true }), ms: 650 },
      { name: "save", args: {}, result: JSON.stringify({ ok: true, saved: true }), ms: 500 },
    ],
  };
}

function userMessage(id: string, text: string, at: number, status: UserChatMessage["status"] = "sent"): UserChatMessage {
  return { id, role: "user", parts: [{ type: "text", id: `${id}-t`, text, streaming: false }], text, createdAt: at, status };
}
function tool(id: string, name: string, args: Record<string, unknown>, state: ToolPart["state"], result?: string): ToolPart {
  return { type: "tool", id, name, args, state, ...(result ? { result: { text: result, content: [{ type: "text", text: result }] } } : {}) };
}

function history(entry: MockBot): ChatMessage[] {
  return entry.turns.flatMap((turn, index): ChatMessage[] => {
    const parts: AssistantPart[] = turn.steps.map((step, s) => tool(`a${index}-s${s}`, step.name, step.args, "done", step.result));
    parts.push({ type: "text", id: `a${index}-text`, text: turn.reply, streaming: false });
    return [userMessage(`u${index}`, turn.user, turn.at), { id: `a${index}`, role: "assistant", parts, createdAt: turn.at + 1, streaming: false, stopReason: "stop" }];
  });
}

export function mockBuilder(entry: () => MockBot, commit: (change: { commands: string[]; turn: MockBot["turns"][number] }) => void): BuilderChat {
  const listeners = new Set<() => void>();
  let snapshot: BuilderSnapshot = { loaded: true, status: "ready", messages: history(entry()), inputs: [], error: null, hasOlder: false, connected: true, agentId: `agent_${entry().bot.id}` };
  let stopped = false;
  let busy = false;
  const set = (patch: Partial<BuilderSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener();
  };
  const replaceLast = (message: AssistantChatMessage) => set({ messages: [...snapshot.messages.slice(0, -1), message] });

  async function turn(text: string, id: string, at: number) {
    busy = true;
    stopped = false;
    set({ status: "submitted", messages: [...snapshot.messages, userMessage(id, text, at, "sending")] });
    await wait(300 * speed());
    set({ messages: snapshot.messages.map((message) => (message.id === id ? userMessage(id, text, at) : message)) });
    await wait(500 * speed());
    const current = entry();
    const p = plan(current, text);
    const assistant: AssistantChatMessage = { id: `a${at}`, role: "assistant", parts: [], createdAt: Date.now(), streaming: true };
    set({ status: "streaming", messages: [...snapshot.messages, assistant] });
    const parts: AssistantPart[] = [];
    for (const [index, step] of p.steps.entries()) {
      if (stopped) break;
      parts.push(tool(`${assistant.id}-s${index}`, step.name, step.args, "running"));
      replaceLast({ ...assistant, parts: [...parts] });
      await wait(step.ms * speed());
      // The code changes when the save lands, as the real builder's would.
      if (step.name === "save") commit({ commands: p.commands, turn: { user: text, steps: p.steps.map(({ name, args, result }) => ({ name, args, result })), reply: p.reply, at } });
      parts[index] = tool(`${assistant.id}-s${index}`, step.name, step.args, "done", step.result);
      replaceLast({ ...assistant, parts: [...parts] });
    }
    if (stopped) {
      replaceLast({ ...assistant, parts, streaming: false, stopReason: "aborted" });
      set({ status: "ready" });
      busy = false;
      return;
    }
    const words = p.reply.split(/(\s+)/);
    let written = "";
    for (let index = 0; index < words.length; index += 3) {
      written += words.slice(index, index + 3).join("");
      replaceLast({ ...assistant, parts: [...parts, { type: "text", id: `${assistant.id}-text`, text: written, streaming: true }] });
      await wait(35 * speed());
    }
    replaceLast({ ...assistant, parts: [...parts, { type: "text", id: `${assistant.id}-text`, text: p.reply, streaming: false }], streaming: false, stopReason: "stop" });
    set({ status: "ready" });
    busy = false;
  }

  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async send(text) {
      if (!text.trim()) throw new Error("Send some text");
      // The classic UI sends nothing while the builder works.
      if (busy) return;
      const at = Date.now();
      const id = `u${at}`;
      void turn(text, id, at);
      return { id };
    },
    // The classic builder never waits on the person.
    answer: async () => {},
    decline: async () => {},
    // Its messages don't fail.
    retry: async () => {},
    loadOlder: async () => false,
    async stop() {
      stopped = true;
    },
    destroy() {
      listeners.clear();
    },
  };
}

