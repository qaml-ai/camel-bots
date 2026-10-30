// The moderation template after the critic's second round (docs/templates/work/findings.md, "moderation + logs: round 2"):
// one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is blocker 1, S2 the
// second should-fix, N the nice-to-haves); W-numbers are the critic's scenarios (critic/moderation-r2). The rig is the
// acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, alarms, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, DAY, edits, field, fireTimers, HOUR, jobs, message, newAccount,
  notes, pastStrike, pool, replyText, rigWith, rowValue, send, setRow, skip,
} from "./templates-moderation-rig.ts";

// ── Blockers ──

test("B1 (W1): a server's own words don't read across ordinary sentences; letters spelled out with a gap after each are still caught", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { blockedWords: "shit, penis" });
  try {
    decideWith(rig, {});
    const fine = ["let's hit the boss after school", "my pen is out of ink lol", "this is it, let's go", "the ship is in at 5"];
    for (const [i, text] of fine.entries()) {
      const run = await message(rig, text, { user: newAccount(400 + i, `F${i}`) });
      assert.deepEqual([text, deletedIds(run).length, notes(run)], [text, 0, []]);
    }
    assert.deepEqual(cases(rig), []);
    const caught = ["well s h i t happens", "ugh s.h.i.t", "oh p e n i s", "S-H-I-T!", "shiiit", "sh1t"];
    for (const [i, text] of caught.entries()) {
      const run = await message(rig, text, { user: newAccount(300 + i, `C${i}`) });
      assert.equal(deletedIds(run).length, 1, text);
    }
  } finally { rig.close(); }
});
