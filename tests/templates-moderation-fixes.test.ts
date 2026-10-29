// The moderation template after the critic's first round (docs/templates/work/findings.md, "moderation + logs: round 1"):
// one test per finding, each failing before its fix. Test names start with the finding's tag (B1 is blocker 1, S3 the
// third should-fix group, N the nice-to-haves). The rig is the acceptance tests' (templates-moderation-rig.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import { components, IDS, TemplateRig, type Run } from "./template-harness.ts";
import {
  A, ADA, alarms, all, B, BO, C, calls, cards, cases, CY, decideWith, deletedIds, edits, field, fireTimers, HOUR, jobs, message, newAccount,
  notes, ok, pool, replyText, rigWith, rowValue, send, setMod, setRow, setStaff, skip, snowflake, type Sent,
} from "./templates-moderation-rig.ts";

const timeouts = (run: Run) => calls(run, "timeout").map(call => call.args.slice(1, 3));

// ── Blockers ──

test("B1: ordinary chat is left alone: a Steam deal on Epic, an Acer Nitro and a PS5, ETH news on twitter.com, a word that is also a gearbox", { skip, timeout: 60_000 }, async () => {
  const rig = await TemplateRig.start(["moderation"], pool);
  try {
    await rig.command("help");
    decideWith(rig, {});
    const people = Array.from({ length: 6 }, (_, i) => newAccount(400 + i, `M${i}`));
    const said = [
      "free on steam this weekend, grab it: https://store.epicgames.com/en-US/free-games",
      "got the Acer Nitro 5 laptop and a PS5 on sale, grab it https://www.amazon.com/deals",
      "the airdrop for eth holders is live, details https://twitter.com/ethereum",
      "that's the chink in their armor, push mid",
      "my tranny is slipping again on the civic",
      "the spic and span guide is here https://www.youtube.com/watch?v=1",
    ];
    for (const [i, text] of said.entries()) {
      const run = await message(rig, text, { user: people[i]! });
      assert.deepEqual([deletedIds(run).length, timeouts(run)], [0, []], text);
    }
    assert.deepEqual(cases(rig), []);
  } finally { rig.close(); }
});

test("B1: a free-gift line to an unlisted site is taken down and nothing more; so is a scam link someone asks about; Allowed sites are never touched", { skip, timeout: 60_000 }, async () => {
  const rig = await rigWith(["moderation"], { allowedSites: "youtube.com, twitter.com, giftz.example" });
  try {
    decideWith(rig, {});
    const [m1, m2, m3, m4] = [1, 2, 3, 4].map(i => newAccount(400 + i, `M${i}`));
    const bait = await message(rig, "claim your free nitro gift now https://nitro-gifts.example/claim", { user: m1!, channel: A });
    const reporting = await message(rig, "someone DMed me 'free nitro https://dlscord-gift.com/x' is this a scam??", { user: m2!, channel: B });
    const airdrop = await message(rig, "ETH airdrop is live, claim it here https://eth-drop.example/go", { user: m3!, channel: C });
    const allowed = await message(rig, "claim your free nitro gift https://giftz.example/claim", { user: m4! });
    for (const run of [bait, reporting, airdrop]) {
      assert.equal(deletedIds(run).length, 1);
      assert.deepEqual(timeouts(run), [], "a scam-like line isn't a timeout");
      assert.deepEqual(calls(run, "deleteMessages"), [], "and no sweep of their other messages");
      assert.match(notes(run)[0] ?? "", /^<@\d+>, I removed your message\. It has a link that looks like a scam\.$/);
    }
    assert.deepEqual(deletedIds(allowed), [], "a link on Allowed sites is never touched");
    assert.deepEqual(cases(rig).map(c => [c.rule_id, c.strikes, c.status]), [["scamline", 0, "open"], ["scamline", 0, "open"], ["scamline", 0, "open"]]);
    const summary = all(await fireTimers(rig, "summary"));
    assert.match(cards(summary)[0]?.embeds?.[0]?.description ?? "", /3 messages removed by No scam-like lines, from 3 members\./);
  } finally { rig.close(); }
});
