import { getQuickJS } from "quickjs-emscripten";
import {
  Event,
  Proposal,
  type BotEvent,
  type TestReport,
  type Files,
  digest,
} from "./domain.ts";
export async function execute(
  source: string,
  event: BotEvent,
  state: Record<string, unknown> = {},
) {
  Event.parse(event);
  if (source.length > 16000) throw new Error("Source too large");
  const q = await getQuickJS(),
    rt = q.newRuntime();
  rt.setMemoryLimit(16 * 1024 * 1024);
  rt.setMaxStackSize(256 * 1024);
  const deadline = Date.now() + 150;
  rt.setInterruptHandler(() => Date.now() > deadline);
  const ctx = rt.newContext();
  try {
    const result = ctx.evalCode(
      `'use strict';${source}\nJSON.stringify(handle(${JSON.stringify(event)},${JSON.stringify(state)}))`,
    );
    if (result.error) {
      const message = ctx.dump(result.error);
      result.error.dispose();
      throw new Error(
        "Sandbox failed: " + String(message.message || message).slice(0, 300),
      );
    }
    const raw = ctx.dump(result.value);
    result.value.dispose();
    if (typeof raw !== "string" || raw.length > 12000)
      throw new Error("Output exceeds 12 KB");
    const proposal = Proposal.parse(JSON.parse(raw));
    if (JSON.stringify(proposal.state).length > 8000)
      throw new Error("State exceeds 8 KB");
    return proposal;
  } finally {
    ctx.dispose();
    rt.dispose();
  }
}
export async function testFiles(files: Files): Promise<TestReport> {
  const cases: TestReport["cases"] = [];
  const event: BotEvent = {
    id: "test-1",
    channelId: "general",
    author: "Miguel",
    text: "@bot hello",
    mentioned: true,
  };
  let state: Record<string, unknown> = {};
  for (const [name, ev] of [
    ["Replies to a mention", event],
    ["Keeps state across events", { ...event, id: "test-2" }],
    ["Ignores ordinary messages", { ...event, id: "test-3", mentioned: false }],
  ] as const) {
    try {
      const result = await execute(files["bot.js"], ev, state);
      const ok = ev.mentioned
        ? result.actions.length > 0
        : result.actions.length === 0;
      state = result.state;
      cases.push({
        name,
        passed: ok,
        detail: ok
          ? result.actions[0]?.text || "No reply sent"
          : "Unexpected reply behavior",
      });
    } catch (e) {
      cases.push({ name, passed: false, detail: (e as Error).message });
    }
  }
  return {
    hash: digest(files),
    passed: cases.every((x) => x.passed),
    cases,
    at: new Date().toISOString(),
  };
}
