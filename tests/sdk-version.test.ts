import { test } from "node:test";
import assert from "node:assert/strict";
import { BUILDER_INSTRUCTIONS } from "../src/api/builder.ts";
import { SDK_CHANGE_DAYS, SDK_CHANGES, SDK_LINE, SDK_NOTE_CHARACTERS, SDK_NOTE_ENTRIES, SDK_STAMP, sdkNote, type SdkChange } from "../src/api/sdk-version.ts";
import { BOT_SDK } from "../src/runtime/typecheck.ts";

const now = new Date("2026-10-28T20:00:00Z");
const at = (date: string) => new Date(`${date}T12:00:00Z`);
const CHANGES: SdkChange[] = [
  { date: "2026-10-28", what: "`ctx.decide`: typed decisions (`read_guide` ai)" },
  { date: "2026-10-21", what: "`userInstall` (`read_guide` module)" },
  { date: "2026-10-16", what: "voice (`read_guide` voice)" },
];
const note = (read: { stamp: string | null; at: Date | null }, changes: readonly SdkChange[] = CHANGES) => sdkNote(read, { now, stamp: "new", changes });
const listed = (text: string | null) => (text ?? "").split("\n").filter(line => line.startsWith("- "));

test("the stamp is the SDK's version in camel-builder's prompt, with the rule that the reference beats memory", () => {
  assert.match(SDK_STAMP, /^[0-9a-f]{10}$/);
  assert.ok(BUILDER_INSTRUCTIONS.includes(SDK_LINE));
  assert.ok(BUILDER_INSTRUCTIONS.includes(`\`${SDK_STAMP}\``));
  assert.match(BOT_SDK, /^\s*decide<const Q extends Questions>\(/m);
  const prompt = BUILDER_INSTRUCTIONS.replace(/\s+/g, " ");
  assert.match(prompt, /It and the guides are the SDK as it is now: they beat memory, old reads and old probes \(`Object\.keys\(ctx\)`\); never conclude an API is missing without rereading\./);
  // The prompt carries only the one-line stamp: the changes are a conversation's note, never the prompt's.
  for (const change of SDK_CHANGES) assert.ok(!BUILDER_INSTRUCTIONS.includes(change.what), change.what);
});

test("up to date, or never read: no note at all", () => {
  assert.equal(note({ stamp: "new", at: at("2026-10-01") }), null);
  assert.equal(note({ stamp: null, at: null }), null);
  assert.equal(sdkNote({ stamp: SDK_STAMP, at: new Date() }), null);
});

test("read at another version: only the changes since that read, newest first", () => {
  const text = note({ stamp: "old", at: at("2026-10-20") })!;
  assert.match(text, /^<sdk-changed>\nThe bot SDK changed since your conversation last read it \(now version `new`\)\.\nNew since then:\n/);
  assert.deepEqual(listed(text), ["- 2026-10-28: `ctx.decide`: typed decisions (`read_guide` ai)", "- 2026-10-21: `userInstall` (`read_guide` module)"]);
  assert.match(text, /before writing or changing code that touches these, reread the relevant parts of `read_sdk_reference` and the guides named\.\n<\/sdk-changed>$/);
  // Read the day of a change: it counts (it may have deployed after).
  assert.deepEqual(listed(note({ stamp: "old", at: at("2026-10-28") })), ["- 2026-10-28: `ctx.decide`: typed decisions (`read_guide` ai)"]);
  // Read before stamps were kept (unknown day): every listed change of the last 30 days.
  assert.equal(listed(note({ stamp: "", at: null })).length, 3);
  // Out of order in the list: still newest first.
  assert.deepEqual(listed(note({ stamp: "", at: null }, [...CHANGES].reverse())).map(line => line.slice(2, 12)), ["2026-10-28", "2026-10-21", "2026-10-16"]);
});

test("changed, but nothing listed that new (or older than 30 days): the generic line to reread", () => {
  const text = note({ stamp: "old", at: at("2026-10-29") })!;
  assert.deepEqual(listed(text), []);
  assert.doesNotMatch(text, /New since then/);
  assert.match(text, /may be out of date: reread the relevant parts of `read_sdk_reference` and the guides you rely on before writing code\./);
  assert.deepEqual(listed(note({ stamp: "", at: null }, [{ date: "2026-09-01", what: "old" }])), []);
});

test("the note is capped: 5 changes and about 600 characters, newest first, then how many more", () => {
  const many = Array.from({ length: 9 }, (_, i): SdkChange => ({ date: `2026-10-${String(28 - i).padStart(2, "0")}`, what: `change ${i}` }));
  const text = note({ stamp: "", at: null }, many)!;
  assert.equal(listed(text).length, SDK_NOTE_ENTRIES);
  assert.equal(listed(text)[0], "- 2026-10-28: change 0");
  assert.match(text, /\n…and 4 more: reread the SDK reference\n/);
  const long = Array.from({ length: 5 }, (_, i): SdkChange => ({ date: `2026-10-${28 - i}`, what: "x".repeat(250) }));
  const capped = note({ stamp: "", at: null }, long)!;
  assert.equal(listed(capped).length, 2);
  assert.ok(listed(capped).join("\n").length <= SDK_NOTE_CHARACTERS);
  assert.match(capped, /…and 3 more: reread the SDK reference/);
  // However long the list, the whole block stays short.
  assert.ok(note({ stamp: "", at: null }, [...many, ...long])!.length < 1_200);
});

test("SDK_CHANGES: newest first, one short line each, none older than 30 days (delete older ones: the reference has them)", () => {
  const oldest = new Date(Date.now() - SDK_CHANGE_DAYS * 86_400_000).toISOString().slice(0, 10);
  for (const change of SDK_CHANGES) {
    assert.match(change.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.ok(change.date >= oldest, `SDK_CHANGES' "${change.what}" (${change.date}) is older than ${SDK_CHANGE_DAYS} days: delete it from src/api/sdk-version.ts`);
    assert.ok(change.what.length <= 150, change.what);
  }
  assert.deepEqual(SDK_CHANGES.map(change => change.date), SDK_CHANGES.map(change => change.date).sort().reverse());
  assert.ok(SDK_CHANGES.length > 0);
});
