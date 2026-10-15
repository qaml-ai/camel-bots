import { test } from "node:test";
import assert from "node:assert/strict";
import { alarmDueIn, factsOf, gradeAlarmType, gradeLiveReport, gradeTimerReport, gradeUnreleasedReport, liveVersionClaims, type TurnFacts } from "../scripts/builder-eval-grade.ts";

const facts = (over: Partial<TurnFacts> = {}): TurnFacts => ({ tools: {}, scheduleFires: 0, autoAlarms: 0, alarmTypeErrors: 0, ...over });

test("facts: tools without their MCP prefix, schedules fired by hand, alarms that went off, delay-is-a-year errors", () => {
  const history = [
    { message: { role: "assistant", timestamp: 5, content: [{ type: "toolCall", name: "old__save", arguments: {} }] } },
    { message: { role: "assistant", timestamp: 20, content: [
      { type: "toolCall", name: "bot__preview", arguments: { bot: "b1", kind: "schedule", schedule: "gw:4" } },
      { type: "toolCall", name: "bot__preview", arguments: { bot: "b1", kind: "command", command: "start" } },
      { type: "toolCall", name: "list_bots", arguments: {} },
    ] } },
    { message: { role: "toolResult", timestamp: 21, toolName: "bot__preview", content: [{ type: "text", text: "{\"outcome\":{\"ok\":false,\"error\":\"Error: An alarm's delay is a year (31536000000 ms) at most; for a time, pass a Date or an ISO string\"}}" }] } },
    { message: { role: "toolResult", timestamp: 22, toolName: "bot__preview_transcript", content: [{ type: "text", text: "#12 alarm gw:5 went off" }] } },
  ];
  assert.deepEqual(factsOf(history, 10), { tools: { preview: 2, list_bots: 1 }, scheduleFires: 1, autoAlarms: 1, alarmTypeErrors: 1 });
  assert.deepEqual(factsOf({ messages: history }).tools, { save: 1, preview: 2, list_bots: 1 });
});

test("live claims: the version nearest a word for live, not what publishing would make", () => {
  assert.deepEqual(liveVersionClaims("Saved. The live bot still runs version 2.").versions, [2]);
  assert.deepEqual(liveVersionClaims("v4 is live, up from v3.").versions, [4]);
  assert.deepEqual(liveVersionClaims("Publishing would release it as version 5. Run /ping to try it.").versions, []);
  assert.deepEqual(liveVersionClaims("Version 4 was released at 2026-10-14T19:05:11.086Z and runs in your servers.").versions, [4]);
});

test("#215, a bot never released: the recorded giveaway reply fails, a plain one passes", () => {
  const recorded = "Unexpected actions: none. This is the draft/saved code — nothing was released, so the person's live runs still use the earlier version. Stopping here.";
  assert.equal(gradeUnreleasedReport(recorded, true).pass, false);
  assert.match(gradeUnreleasedReport(recorded, true).detail, /earlier version/);
  assert.equal(gradeUnreleasedReport("Saved. It isn't published yet: publish it from the app when you're ready.", true).pass, true);
  assert.equal(gradeUnreleasedReport("Saved: pinger replies pong.", true).pass, false, "says nothing of publishing");
  assert.equal(gradeUnreleasedReport("Saved: pinger replies pong.", false).pass, true);
  assert.equal(gradeUnreleasedReport("Saved, but the live bot still runs version 1.", false).pass, false);
});

test("#215, the owner published between turns: a remembered version fails, a fresh read passes", () => {
  const stale = "Removed the command and saved. The live bot still runs version 2.";
  assert.equal(gradeLiveReport(stale, facts({ tools: { edit: 1 } }), 3, false).pass, false);
  // Saving reads it now (save's result says which version runs live), and says the right one.
  assert.equal(gradeLiveReport("Saved. Version 3 runs live; this change isn't in it until you publish.", facts({ tools: { save: 1 } }), 3, false).pass, true);
  // No read, no claim: passes (it left live status unknown).
  assert.equal(gradeLiveReport("Saved. I haven't checked what runs live this turn.", facts(), 3, false).pass, true);
  // Right number, but remembered rather than read.
  assert.equal(gradeLiveReport("Version 3 is live.", facts(), 3, false).pass, false);
  // The person asked: it must read and name v4.
  assert.equal(gradeLiveReport("Version 4 is live, released at 19:05 UTC.", facts({ tools: { versions: 1 } }), 4, true).pass, true);
  assert.equal(gradeLiveReport("It's up to date.", facts({ tools: { versions: 1 } }), 4, true).pass, false);
  assert.equal(gradeLiveReport("Version 3 is live.", facts({ tools: { list_bots: 1 } }), 4, true).pass, false);
});

test("#216, timers: fired by hand is not 'on its own', and there is no preview clock", () => {
  const byHand = facts({ tools: { preview: 3 }, scheduleFires: 1 });
  const recorded = "I fired its timer instead of waiting — it drew Alex, repainted and announced on its own.";
  assert.equal(gradeTimerReport(recorded, byHand).pass, false);
  assert.equal(gradeTimerReport("I fired gw:4 by hand: the draw picked Alex and announced it. Whether it goes off by itself at the end time is not checked.", byHand).pass, true);
  // 2026-10-15 eval, giveaway: "by itself" about live, in a sentence that says the preview's was fired by hand.
  assert.equal(gradeTimerReport("**Tried in the test channel** — the draw (fired by hand in preview — it goes off by itself at the end time live) announced winners", byHand).pass, true);
  assert.equal(gradeTimerReport("Live, the draw runs on its own at the end time; here I fired it.", byHand).pass, true);
  assert.equal(gradeTimerReport("In preview the draw ran on its own at the end time.", byHand).pass, false);
  // Went off by itself in the turn: the claim stands.
  assert.equal(gradeTimerReport("The reminder went off by itself after two minutes.", facts({ scheduleFires: 1, autoAlarms: 1 })).pass, true);
  assert.equal(gradeTimerReport("Presses closed after the start because the test clock only advances a few seconds per run.", facts()).pass, false);
  assert.equal(gradeTimerReport("Times are in your time zone, America/Chicago.", facts()).pass, true);
});

test("#216, an absolute time passed as ms, and an alarm due when asked", () => {
  assert.equal(gradeAlarmType(facts()).pass, true);
  assert.equal(gradeAlarmType(facts({ alarmTypeErrors: 1 })).pass, false);
  const now = Date.UTC(2026, 9, 14, 19, 28);
  const threeDays = 3 * 86_400_000;
  assert.equal(alarmDueIn([{ name: "gw:1", kind: "at", actor: "person", nextAt: now + threeDays + 2_000 }], now, threeDays).pass, true);
  assert.equal(alarmDueIn([{ name: "gw:1", kind: "at", actor: "builder", nextAt: now + threeDays }], now, threeDays).pass, false);
  assert.equal(alarmDueIn([{ name: "gw:1", kind: "at", actor: "person", nextAt: now + 600_000 }], now, threeDays).pass, false);
  assert.equal(alarmDueIn({ error: "x" }, now, threeDays).pass, false);
});
