import type { ToolPart } from "@camelai/run/chat";
import { expect, it } from "vitest";
import { ABORTED, declinedAnswer, declinedCall, EXPIRED, inputOutcome, SUPERSEDED } from "./inputs";

const part = (state: ToolPart["state"], text?: string): ToolPart => ({
  type: "tool", id: "p", name: "bot__publish_bot", args: {}, state, ...(text !== undefined ? { result: { text, content: [] } } : {}),
});
const note = { answeredBy: "Rowan", waited: "4s" };

it("writes camelRun's words for a call closed without running", () => {
  expect(SUPERSEDED).toBe("Not answered: the user sent a new message instead (next).");
  expect(EXPIRED).toBe("Not answered: the request for input expired.");
  expect(ABORTED).toBe("Cancelled by the application before anyone answered.");
  expect(declinedCall(note)).toBe('The user declined this call. It did not run. {"answeredBy":"Rowan","waited":"4s"}');
  expect(declinedCall(note, "not yet")).toBe('The user declined this call: not yet. It did not run. {"answeredBy":"Rowan","waited":"4s"}');
  expect(declinedAnswer(note)).toBe('The user declined to answer. {"answeredBy":"Rowan","waited":"4s"}');
});

it("reads how a call that waited on the person went", () => {
  expect(inputOutcome(part("input_required"))).toBe("waiting");
  expect(inputOutcome(part("running"))).toBe("waiting");
  expect(inputOutcome(part("done", "{}"))).toBe("done");
  expect(inputOutcome(part("error", declinedCall(note)))).toBe("declined");
  expect(inputOutcome(part("error", declinedAnswer(note)))).toBe("declined");
  expect(inputOutcome(part("error", JSON.stringify({ error: "The user declined tool 'bot__publish_bot'", reason: null })))).toBe("declined");
  expect(inputOutcome(part("error", JSON.stringify({ error: "Discord said no", reason: null })))).toBe("failed");
  expect(inputOutcome(part("error", "{not valid json"))).toBe("failed");
  expect(inputOutcome(part("error", SUPERSEDED))).toBe("superseded");
  expect(inputOutcome(part("error", EXPIRED))).toBe("expired");
  expect(inputOutcome(part("error", ABORTED))).toBe("cancelled");
  expect(inputOutcome(part("error", "Discord said no"))).toBe("failed");
});
