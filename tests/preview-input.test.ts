import { test } from "node:test";
import assert from "node:assert/strict";
import { previewAsked, type PreviewInput } from "../src/api/bots.ts";

test("preview kinds follow an unambiguous command, component or message, without inventing input", () => {
  assert.deepEqual(previewAsked({ kind: "message", command: "settings", content: "" }), { kind: "command", command: "settings" });
  assert.deepEqual(previewAsked({ kind: "message", customId: "ticket:open", messageId: "123" }), { kind: "interaction", customId: "ticket:open", messageId: "123" });
  assert.deepEqual(previewAsked({ kind: "message", command: "apply", fields: { why: "test" } }), { kind: "interaction", customId: "apply", fields: { why: "test" } });
  for (const kind of ["command", "interaction"] as const) {
    assert.deepEqual(previewAsked({ kind, content: "hello", as: "pip" }), { kind: "message", content: "hello", as: "pip" });
    assert.deepEqual(previewAsked({ kind, attachments: ["file"] }), { kind: "message", attachments: ["file"] });
  }
  // Existing command-to-interaction recovery still supports attachments.
  assert.deepEqual(previewAsked({ kind: "interaction", command: "upload", attachments: ["file"] }), { kind: "command", command: "upload", attachments: ["file"] });
  assert.deepEqual(previewAsked({ kind: "command", customId: "upload", attachments: ["file"] }), { kind: "interaction", customId: "upload", attachments: ["file"] });
});

test("preview recovery leaves empty, ambiguous and unrelated events for validation", () => {
  const inputs: PreviewInput[] = [
    { kind: "message" }, { kind: "interaction" }, { kind: "command" },
    { kind: "interaction", fields: { why: "test" } },
    { kind: "interaction", customId: "apply", fields: {} },
    { kind: "interaction", content: "hello", modal: "apply" },
    { kind: "interaction", content: "hello", fields: {} },
    { kind: "message", content: "/settings", command: "settings" },
    { kind: "command", command: "settings", as: "pip" },
    { kind: "speech", content: "hello" }, { kind: "messageEdited", content: "changed" },
  ];
  for (const input of inputs) assert.deepEqual(previewAsked(input), input);
});
