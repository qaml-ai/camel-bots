// The help desk, after its first review: one test for each finding it fixed, run through the real runtime like
// tests/templates-helpdesk.test.ts. Its helpers are a smaller copy of that file's.
// Bo asks, Cy is staff or another member, Ada owns the server. #general is the help channel, #levels the help requests
// channel, #spam the rules channel.
// Server-storage and host/copy round-1 tests; bot-storage runs in tests/templates-helpdesk-round1-bot.test.ts and S3-E4 checks in tests/templates-helpdesk-round1-checks.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { TURN_LIMITS } from "../src/app/agents.ts";
import { checkTypes } from "../src/runtime/typecheck.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { COPY, LIMITS } from "../templates/lib/helpdesk/config.ts";
import { registerHelpdeskRound1Lifecycle, registerHelpdeskRound1StorageSuite } from "./templates-helpdesk-round1-helpers.ts";

registerHelpdeskRound1Lifecycle();

test("the documented busy-server example uses the host turn limit and the help desk queue", () => {
  const doc = readFileSync(new URL("../docs/templates/ai-helpdesk.md", import.meta.url), "utf8");
  const limits = doc.split("**Keys and limits.**")[1]!.split("**When the turn ends**")[0]!;
  const active = TURN_LIMITS.perBot + LIMITS.waiting;
  const combined = active + 900 + 1;
  assert.ok(limits.includes(`${TURN_LIMITS.perBot} simultaneous turns per bot`));
  assert.ok(limits.includes(`${active} keys`));
  const withEdits = (1 + LIMITS.reasks) * active;
  assert.ok(limits.includes(`${withEdits} keys`));
  assert.ok(limits.includes(`${2 * withEdits} keys`));
  assert.ok(limits.includes(`${combined} keys`));
  assert.ok(limits.includes(`${TURN_LIMITS.agentsPerBot - combined} of 1,000`));
  assert.doesNotMatch(limits, /4 running|all-in-one/i);
});

test("ordinary question changes can only erase wording", async () => {
  const { files } = await assembleTemplate(["helpdesk"]);
  files["guard.ts"] = `import type { QuestionChange } from "./lib/helpdesk/store.ts";
    const erase: QuestionChange = { text: "", norm: "" };
    // @ts-expect-error Only a re-ask can replace the words.
    const words: QuestionChange = { text: "Which gate?" };
    // @ts-expect-error Only a re-ask can replace the search wording.
    const norm: QuestionChange = { norm: "gate" };
    // @ts-expect-error Only a re-ask can move the time the question was asked.
    const time: QuestionChange = { asked_at: 123 };
    // @ts-expect-error The Discord message id belongs only in a pending prompt.
    const target: QuestionChange = { reply_to: "730000000000000001" };`;
  assert.deepEqual(checkTypes(files), []);
});

test("the retention notice explains what happens when Discord refuses a card redraw", () => {
  const doc = readFileSync(new URL("../docs/templates/ai-helpdesk.md", import.meta.url), "utf8");
  const kept = doc.split("**What is kept, and for how long**")[1]!.replace(/\s+/g, " ");
  assert.match(kept, /old words until staff delete (it|the card)/i);
});

test("the retention notice covers cards whose questions were erased before version 33", () => {
  const doc = readFileSync(new URL("../docs/templates/ai-helpdesk.md", import.meta.url), "utf8");
  const kept = doc.split("**What is kept, and for how long**")[1]!.replace(/\s+/g, " ");
  assert.match(kept, /cards of questions erased before version 33 keep their old words until staff delete them/i);
});

test("both help desk guides list the rating timer and explain edits during deferred replies", () => {
  for (const path of ["../templates/lib/helpdesk/README.md", "../docs/templates/ai-helpdesk.md"]) {
    const paragraphs = readFileSync(new URL(path, import.meta.url), "utf8").split("\n\n").map(p => p.replace(/\s+/g, " "));
    const timers = paragraphs.find(p => p.includes("`drain`"));
    assert.match(timers ?? "", /`rating`/, path);
    const notice = paragraphs.find(p => p.includes(COPY.changedWhileAnswering));
    assert.match(notice ?? "", /correction's reply (is waiting|waits) on Discord/, path);
  }
});

registerHelpdeskRound1StorageSuite("server");
