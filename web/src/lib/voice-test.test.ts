import { describe, expect, it } from "vitest";
import { callLines, latencyText, spokenEntries, spokenText } from "./voice-test";

describe("voice test", () => {
  it("reads what the bot said aloud off the test channel's notes", () => {
    expect(spokenText("🔊 Said aloud in voice channel Lounge (voice coral): “It's noon in Lima.” (a preview changes nothing in Discord)")).toBe("It's noon in Lima.");
    expect(spokenText("Joined voice channel Lounge to listen")).toBeNull();
    expect(spokenEntries([
      { id: "1-0", author: "system", message: { content: "🔊 Said aloud in voice channel Lounge: “Hi!”" } },
      { id: "1-1", author: "bot", message: { content: "🔊 Said aloud: “not a note”" } },
      { id: "2-0", author: "system", message: { content: "Left voice" } },
    ])).toEqual([{ id: "1-0", text: "Hi!" }]);
  });

  it("makes the composer's rows into a call's lines", () => {
    expect(callLines([
      { who: "you", says: " Mochi, hi ", after: "" },
      { who: "sam", says: "", after: "3" },
      { who: "alex", says: "and me?", after: "2.5" },
      { who: "you", says: "thanks", after: "x" },
    ])).toEqual([{ says: "Mochi, hi" }, { says: "and me?", as: "alex", after: 2.5 }, { says: "thanks" }]);
  });

  it("says a step's latency in words", () => {
    const step = { at: 1, who: "You", says: "Mochi", addressed: true, delivered: true, run: 1, ok: true, spoken: ["Hi"], written: [] };
    expect(latencyText({ ...step, estimate: { pipelineMs: 1650, handlerMs: 40, firstAudioMs: 2140 } })).toBe("~2.1 s to first audio");
    expect(latencyText({ ...step, estimate: { pipelineMs: 1650, handlerMs: 40, agent: true } })).toMatch(/^~1\.6 s until it starts answering/);
    expect(latencyText(step)).toBeNull();
  });
});
