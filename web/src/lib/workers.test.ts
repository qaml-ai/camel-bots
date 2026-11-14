import type { AssistantChatMessage, ToolPart, UserChatMessage } from "@camelai/run/chat";
import { describe, expect, it } from "vitest";
import { chatRows } from "./chat-rows";
import { managerAnswerBlock } from "@shared/manager-answer";
import { isManagerCall, managerBriefId, managerNotice, stepOf, workerAgent, workerLine, workerOutput } from "./workers";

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

  it("show a notification no line is for on its own", () => {
    const rows = chatRows([notice("n1", "w9", "aborted", {}, at)], bots);
    expect(rows.map((row) => row.kind)).toEqual(["day", "notice"]);
  });

  it("say what a worker is doing, then how it ended", () => {
    const part = handed("t1", "mochi", "w1", {
      subagent: { agentId: "w1", name: "bot-mochi", messages: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bot__preview", arguments: { bot: "mochi", kind: "command", command: "roll" } }] } as never] },
    });
    expect(workerAgent(part)).toBe("w1");
    expect(workerLine(part, null, "🎲 mochi", { command: (name) => `/mochi ${name}` })).toMatchObject({ state: "live", text: "Updating 🎲 mochi… Trying /mochi roll" });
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
    expect(workerLine(part, null, "mochi", {}, watched).text).toBe("Updating mochi… Testing your bot");
    expect(stepOf([call("bot__save", {}), { role: "user", content: "next task" }])).toBeNull();
    // The sub-agent's end seen live, before the notification is in the history.
    expect(workerLine({ ...part, subagent: { ...part.subagent!, status: "completed" } }, null, "mochi")).toMatchObject({ state: "done", text: "Updated mochi" });
  });
});

describe("a shared bot's manager agent in the chat", () => {
  const brief = (id: string, bot: string, agentId: string, briefId = "mb_1") =>
    tool(id, "bot__work_on_bot", { bot, task: "Add /roll" }, { result: { text: "", content: [], data: { bot: { id: "b1", name: bot }, sentTo: "manager", agentId, brief: briefId } } });
  const answer = (id: string, agentId: string, value: Record<string, unknown>, when: number): UserChatMessage => ({
    id, role: "user", parts: [], text: managerAnswerBlock("mochi", agentId, value), createdAt: when, status: "sent", from: { id: "u1", name: "@mochi's manager" },
  });

  it("folds its answer into the brief's line, never as the person's words", () => {
    const rows = chatRows([
      builder("a1", [brief("t1", "mochi", "m1")], at),
      answer("u2", "m1", { status: "completed", summary: "Added /roll", checks: "passed", saved: true, questions: ["Which dice?"] }, at + 60_000),
    ], bots);
    const worker = rows.find((row) => row.kind === "worker");
    expect(worker).toMatchObject({ bot: "mochi", agentId: "m1", manager: true });
    expect(rows.some((row) => row.kind === "user")).toBe(false);
    if (worker?.kind !== "worker") throw new Error("no line");
    expect(workerLine(worker.part, worker.notice, "mochi")).toMatchObject({ state: "done", text: "Updated mochi · checks passed · saved" });
    expect(workerOutput(worker.notice)?.questions).toEqual(["Which dice?"]);
  });

  it("matches queued and out-of-order manager answers to their brief, and old answers to the oldest row", () => {
    const calls = builder("a1", [brief("t1", "mochi", "m1", "mb_first"), brief("t2", "mochi", "m1", "mb_second")], at);
    expect(managerBriefId(calls.parts[0] as ToolPart)).toBe("mb_first");
    expect(managerBriefId(handed("legacy", "mochi", "m1"))).toBeNull();
    const stopped = answer("u1", "m1", { status: "stopped", briefId: "mb_second" }, at + 1);
    const rows = chatRows([calls, stopped], bots).filter(row => row.kind === "worker");
    expect(rows.map(row => [row.key, row.notice?.id])).toEqual([["t1", undefined], ["t2", "u1"]]);
    const completed = answer("u2", "m1", { status: "completed", briefId: "mb_first" }, at + 2);
    const both = chatRows([calls, stopped, completed], bots).filter(row => row.kind === "worker");
    expect(both.map(row => [row.key, row.notice?.id])).toEqual([["t1", "u2"], ["t2", "u1"]]);
    const legacy = chatRows([calls, answer("old", "m1", { status: "completed" }, at + 1)], bots).filter(row => row.kind === "worker");
    expect(legacy.map(row => row.notice?.id)).toEqual(["old", undefined]);
  });

  it("says its manager is on it while it works, and how it stopped", () => {
    const part = brief("t1", "mochi", "m1");
    expect(isManagerCall(part)).toBe(true);
    expect(isManagerCall(handed("t2", "mochi", "w1"))).toBe(false);
    expect(workerLine(part, null, "mochi")).toMatchObject({ state: "live", text: "mochi's manager is on it…" });
    expect(workerLine(part, managerNotice(answer("u3", "m1", { status: "stopped" }, at)), "mochi").state).toBe("stopped");
    // Anything else a person wrote stays theirs.
    expect(managerNotice({ id: "u4", role: "user", parts: [], text: "‹bot-manager>\nhi\n{}\n</bot-manager>", createdAt: at, status: "sent" })).toBeNull();
  });
});
