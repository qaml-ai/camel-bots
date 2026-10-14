import type { AssistantChatMessage, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import { chatRows } from "./chat-rows";
import { stepOf, workerAgent, workerLine, workerOutput } from "./workers";

const bots = [
  { id: "b1", name: "mochi" },
  { id: "b2", name: "quizzy" },
];
const at = new Date(2026, 9, 9, 9, 0).getTime();
const tool = (id: string, name: string, args: Record<string, unknown> = {}, extra: Partial<ToolPart> = {}): ToolPart => ({ type: "tool", id, name, args, state: "done", ...extra });
const handed = (id: string, bot: string, agentId: string, extra: Partial<ToolPart> = {}) =>
  tool(id, "bot__work_on_bot", { bot, task: "Add /roll" }, { result: { text: JSON.stringify({ agentId, name: `bot-${bot}` }), content: [], data: { agentId, name: `bot-${bot}` } }, ...extra });
const builder = (id: string, parts: AssistantChatMessage["parts"], when: number): AssistantChatMessage => ({ id, role: "assistant", parts, createdAt: when, streaming: false });
const notice = (id: string, agentId: string, status: string, output: unknown, when: number): UserChatMessage => ({
  id, role: "user", parts: [], text: JSON.stringify(output), createdAt: when, status: "sent", agent: { kind: "notification", agentId, name: "bot-mochi", status, output },
});

describe("workers in the chat", () => {
  it("fold each work_on_bot call into a line of its own, which the worker's notification ends", () => {
    const rows = chatRows([
      builder("a1", [handed("t1", "mochi", "w1"), handed("t2", "@quizzy", "w2"), tool("t3", "bot__list_bots")], at),
      notice("n1", "w1", "completed", { summary: "Added /roll", checks: "passed", saved: true, questions: [] }, at + 60_000),
    ], bots);
    const workers = rows.filter((row) => row.kind === "worker");
    expect(workers.map((row) => [row.bot, row.agentId, !!row.notice])).toEqual([["mochi", "w1", true], ["quizzy", "w2", false]]);
    // The notification is no bubble of the person's, and the builder's other steps fold as before.
    expect(rows.some((row) => row.kind === "user")).toBe(false);
    expect(rows.filter((row) => row.kind === "work")).toHaveLength(1);
  });

  it("queue a task handed to a worker that is busy: it waits for the one before, and each notification ends the first still going", () => {
    // BUILDER_DELEGATE always: "also make it blue" mid-task goes to the same worker, behind the task under way.
    const first = handed("t1", "mochi", "w1");
    const second = handed("t2", "mochi", "w1");
    const going = chatRows([builder("a1", [first], at), builder("a2", [second], at + 10_000)], bots).filter((row) => row.kind === "worker");
    expect(going.map((row) => [row.key, row.queued])).toEqual([["t1", false], ["t2", true]]);
    expect(workerLine(second, null, "mochi", {}, null, true)).toMatchObject({ state: "live", text: "Queued for mochi…" });
    const one = chatRows([
      builder("a1", [first], at), builder("a2", [second], at + 10_000),
      notice("n1", "w1", "completed", { summary: "Added /roll", checks: "passed", saved: true, questions: [] }, at + 60_000),
    ], bots).filter((row) => row.kind === "worker");
    expect(one.map((row) => [row.key, row.notice?.id ?? null, row.queued])).toEqual([["t1", "n1", false], ["t2", null, false]]);
    const both = chatRows([
      builder("a1", [first], at), builder("a2", [second], at + 10_000),
      notice("n1", "w1", "completed", {}, at + 60_000), notice("n2", "w1", "completed", {}, at + 90_000),
    ], bots).filter((row) => row.kind === "worker");
    expect(both.map((row) => [row.key, row.notice?.id])).toEqual([["t1", "n1"], ["t2", "n2"]]);
  });

  it("show a notification no line is for on its own", () => {
    const rows = chatRows([notice("n1", "w9", "aborted", {}, at)], bots);
    expect(rows.map((row) => row.kind)).toEqual(["day", "notice"]);
  });

  it("say what a worker is doing, then how it ended", () => {
    const part = handed("t1", "mochi", "w1", {
      subagent: { agentId: "w1", name: "bot-mochi", messages: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bot__preview", arguments: { bot: "mochi", kind: "command", command: "roll" } }] } as never] },
    });
    expect(workerAgent(part)).toBe("w1");
    expect(workerLine(part, null, "🎲 mochi", { plain: true, command: (name) => `/mochi ${name}` })).toMatchObject({ state: "live", text: "Updating 🎲 mochi… Trying /mochi roll" });
    expect(workerLine(handed("t1", "mochi", "w1"), null, "mochi")).toMatchObject({ state: "live", text: "Updating mochi…" });
    const done = notice("n1", "w1", "completed", { summary: "Added /roll", checks: "passed", saved: true, questions: ["Which dice?"] }, at);
    expect(workerLine(part, done, "🎲 mochi")).toMatchObject({ state: "done", text: "Updated 🎲 mochi · checks passed · saved" });
    expect(workerOutput(done)?.questions).toEqual(["Which dice?"]);
    expect(workerLine(part, notice("n2", "w1", "aborted", {}, at), "mochi")).toMatchObject({ state: "stopped", text: "Stopped working on mochi" });
    expect(workerLine(part, notice("n3", "w1", "failed", {}, at), "mochi").state).toBe("failed");
    expect(workerLine(handed("t1", "mochi", "w1", { state: "error" }), null, "mochi")).toMatchObject({ state: "failed", text: "Couldn't hand mochi to its worker" });
    // Its own stream, watched: its newest step in this task, never an earlier task's.
    const call = (name: string, args: Record<string, unknown>) => ({ role: "assistant", content: [{ type: "toolCall", id: name, name, arguments: args }] });
    const watched = [call("bot__save", {}), { role: "user", content: "Add /roll" }, call("bot__check", { bot: "mochi" })];
    expect(workerLine(part, null, "mochi", {}, watched).text).toBe("Updating mochi… Running checks");
    expect(stepOf([call("bot__save", {}), { role: "user", content: "next task" }])).toBeNull();
    // The sub-agent's end seen live, before the notification is in the history.
    expect(workerLine({ ...part, subagent: { ...part.subagent!, status: "completed" } }, null, "mochi")).toMatchObject({ state: "done", text: "Updated mochi" });
  });
});
