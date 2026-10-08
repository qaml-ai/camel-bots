import { describe, expect, it } from "vitest";
import { dropDraft, handDraft, peekDraft } from "./builder-draft";

describe("builder drafts", () => {
  it("waits for its bot's message box, and is gone once dropped", () => {
    handDraft("bot_mochi", "The roll command is failing, can you fix it?");
    expect(peekDraft("bot_quizzy")).toBeUndefined();
    expect(peekDraft("bot_mochi")).toBe("The roll command is failing, can you fix it?");
    // Read twice (React may render twice) until it's used.
    expect(peekDraft("bot_mochi")).toBe("The roll command is failing, can you fix it?");
    dropDraft("bot_quizzy");
    expect(peekDraft("bot_mochi")).toBeDefined();
    dropDraft("bot_mochi");
    expect(peekDraft("bot_mochi")).toBeUndefined();
  });
  it("keeps only the latest", () => {
    handDraft("bot_mochi", "first");
    handDraft("bot_penny", "second");
    expect(peekDraft("bot_mochi")).toBeUndefined();
    expect(peekDraft("bot_penny")).toBe("second");
  });
});
