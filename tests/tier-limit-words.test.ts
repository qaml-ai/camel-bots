import assert from "node:assert/strict";
import { test } from "node:test";
import { COUNTED_RESOURCES, RESOURCE_LIMIT_KEYS, tierLimitCounts, tierLimitWords, type CountedResource, type TierLimitCounts } from "../src/shared/tier-limit-words.ts";
import { PLAN_TIERS, tierLimits, type PlanTier } from "../src/shared/tiers.ts";

function check(resource: CountedResource, tier: PlanTier, current: number, adding: number,
  expected: Pick<TierLimitCounts, "needed" | "requiredTier" | "upgradeTier" | "upgradeNeeded">, message: string) {
  const detail = tierLimitCounts(resource, tier, current, adding);
  assert.ok(detail);
  assert.deepEqual(detail, { resource, tier, current, adding, limit: tierLimits(tier)[RESOURCE_LIMIT_KEYS[resource]], ...expected });
  assert.equal(tierLimitWords(detail), message);
}

test("Free live bot refusals name the cheapest plan that fits", () => {
  check("bot", "free", 1, 1, { needed: 1, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "You've reached your Free plan limit of 1 live bot. Existing bots stay online. Upgrade to camelBot Plus for up to 3, or camelBot Pro for up to 10.");
  check("bot", "free", 2, 1, { needed: 2, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "You have 2 live bots, over your Free plan limit of 1. Existing bots stay online. Upgrade to camelBot Plus for up to 3, or camelBot Pro for up to 10.");
  check("bot", "free", 5, 1, { needed: 5, requiredTier: "pro", upgradeTier: "pro", upgradeNeeded: 0 },
    "You have 5 live bots, over your Free plan limit of 1. Existing bots stay online. Upgrade to camelBot Pro for up to 10.");
});

test("when no plan fits, live bot refusals count how many to pause on each plan that helps", () => {
  check("bot", "free", 12, 1, { needed: 12, requiredTier: null, upgradeTier: "pro", upgradeNeeded: 3 },
    "You have 12 live bots, over your Free plan limit of 1. Existing bots stay online. Pause 12 bots to make room, or upgrade to camelBot Pro and pause 3.");
  check("bot", "plus", 12, 1, { needed: 10, requiredTier: null, upgradeTier: "pro", upgradeNeeded: 3 },
    "You have 12 live bots, over your camelBot Plus limit of 3. Existing bots stay online. Pause 10 bots to make room, or upgrade to camelBot Pro and pause 3.");
  check("bot", "pro", 12, 1, { needed: 3, requiredTier: null, upgradeTier: null, upgradeNeeded: null },
    "You have 12 live bots, over your camelBot Pro limit of 10. Existing bots stay online. Pause 3 bots to make room.");
  check("bot", "pro", 10, 1, { needed: 1, requiredTier: null, upgradeTier: null, upgradeNeeded: null },
    "You've reached your camelBot Pro limit of 10 live bots. Existing bots stay online. Pause a bot to make room.");
});

test("adding several schedules or pages can cross a limit from below", () => {
  check("schedule", "free", 1, 4, { needed: 2, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "That would give this bot 5 repeating schedules, over your Free plan limit of 3 per bot. Upgrade to camelBot Plus for up to 25, or camelBot Pro for up to 100.");
  check("schedule", "pro", 98, 5, { needed: 3, requiredTier: null, upgradeTier: null, upgradeNeeded: null },
    "That would give this bot 103 repeating schedules, over your camelBot Pro limit of 100 per bot. Remove 3 repeating schedules to make room.");
  check("page", "free", 0, 3, { needed: 1, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "That would give this bot 3 custom pages, over your Free plan limit of 2 per bot. Upgrade to camelBot Plus or camelBot Pro for up to 10.");
});

test("Plus and Pro have the same page limit", () => {
  check("page", "free", 15, 1, { needed: 14, requiredTier: null, upgradeTier: "plus", upgradeNeeded: 6 },
    "This bot has 15 custom pages, over your Free plan limit of 2 per bot. Existing pages stay editable. Combine or remove 14 pages to make room, or upgrade to camelBot Plus and combine or remove 6.");
  check("page", "plus", 12, 1, { needed: 3, requiredTier: null, upgradeTier: null, upgradeNeeded: null },
    "This bot has 12 custom pages, over your camelBot Plus limit of 10 per bot. Existing pages stay editable. Combine or remove 3 pages to make room.");
});

test("Free owners can add custom apps or editors only after upgrading", () => {
  check("byob", "free", 0, 1, { needed: 1, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "Custom Discord apps aren't included in your Free plan. Upgrade to camelBot Plus for up to 1, or camelBot Pro for up to 5.");
  check("byob", "free", 2, 1, { needed: 3, requiredTier: "pro", upgradeTier: "pro", upgradeNeeded: 0 },
    "Your Free plan doesn't include custom Discord apps, but you have 2. Existing apps stay online. Upgrade to camelBot Pro for up to 5.");
  check("byob", "free", 7, 1, { needed: 8, requiredTier: null, upgradeTier: "pro", upgradeNeeded: 3 },
    "Your Free plan doesn't include custom Discord apps, but you have 7. Existing apps stay online. Upgrade to camelBot Pro and remove 3 unused apps to make room.");
  check("collaborator", "free", 0, 1, { needed: 1, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "Editors aren't included in your Free plan. Upgrade to camelBot Plus for up to 1, or camelBot Pro for up to 5.");
  check("collaborator", "free", 2, 1, { needed: 3, requiredTier: "pro", upgradeTier: "pro", upgradeNeeded: 0 },
    "Your Free plan doesn't include editors, but this bot has 2, counting pending invites. Existing editors keep access. Upgrade to camelBot Pro for up to 5.");
  check("collaborator", "free", 5, 1, { needed: 6, requiredTier: null, upgradeTier: "pro", upgradeNeeded: 1 },
    "Your Free plan doesn't include editors, but this bot has 5, counting pending invites. Existing editors keep access. Upgrade to camelBot Pro and remove an editor or cancel a pending invite to make room.");
  check("collaborator", "free", 7, 1, { needed: 8, requiredTier: null, upgradeTier: "pro", upgradeNeeded: 3 },
    "Your Free plan doesn't include editors, but this bot has 7, counting pending invites. Existing editors keep access. Upgrade to camelBot Pro and remove 3 editors or pending invites to make room.");
});

test("paid plans allow unlimited servers, and Pro enables new public links", () => {
  check("server", "free", 10, 1, { needed: 1, requiredTier: "plus", upgradeTier: "plus", upgradeNeeded: 0 },
    "You've reached your Free plan limit of 10 servers per bot. Existing servers stay connected. Upgrade to camelBot Plus or camelBot Pro to remove the limit.");
  assert.equal(tierLimitWords({ resource: "public_link", tier: "plus", requiredTier: "pro", limit: 0, current: 0,
    adding: 1, needed: 1, upgradeTier: "pro", upgradeNeeded: 0 }),
    "Public install links come with camelBot Pro. Existing links keep working. Upgrade to camelBot Pro to turn on a new one.");
});

test("each resource has singular and plural instructions for making room", () => {
  for (const [resource, one, two] of [
    ["bot", "Pause a bot to make room.", "Pause 2 bots to make room."],
    ["byob", "Remove an unused app to make room.", "Remove 2 unused apps to make room."],
    ["server", "Remove a server to make room.", "Remove 2 servers to make room."],
    ["schedule", "Remove a repeating schedule to make room.", "Remove 2 repeating schedules to make room."],
    ["page", "Combine or remove a page to make room.", "Combine or remove 2 pages to make room."],
    ["collaborator", "Remove an editor or cancel a pending invite to make room.", "Remove 2 editors or pending invites to make room."],
  ] as const) {
    for (const [needed, sentence] of [[1, one], [2, two]] as const) {
      // Paid plans allow unlimited servers. Exercise those two renderer sentences with a hypothetical server cap.
      const limit = tierLimits("pro")[RESOURCE_LIMIT_KEYS[resource]] ?? 10;
      const current = limit + needed - 1;
      const detail = resource === "server"
        ? { resource, tier: "pro" as const, current, limit, adding: 1, needed, requiredTier: null, upgradeTier: null, upgradeNeeded: null }
        : tierLimitCounts(resource, "pro", current, 1);
      assert.ok(detail);
      assert.equal(tierLimitWords(detail)?.split(". ").at(-1), sentence);
    }
  }
});

test("across plans and additions, counts and instructions agree with the plan limit", () => {
  for (const resource of COUNTED_RESOURCES) {
    for (const tier of PLAN_TIERS) {
      const limit = tierLimits(tier)[RESOURCE_LIMIT_KEYS[resource]];
      for (let current = 0; current <= 15; current++) {
        for (let adding = 1; adding <= 4; adding++) {
          const total = current + adding;
          const detail = tierLimitCounts(resource, tier, current, adding);
          if (limit === null || total <= limit) {
            assert.equal(detail, null);
            continue;
          }
          assert.ok(detail);
          assert.equal(detail.needed, total - limit);
          const message = tierLimitWords(detail);
          assert.ok(message);
          assert.doesNotMatch(message, /—| - |: /);
          for (const [, quantity] of message.matchAll(/\b(?:pause|remove) (\d+|an?|one)\b/gi)) {
            const count = /^\d+$/.test(quantity) ? Number(quantity) : 1;
            assert.ok(count <= total, message);
          }
          if (limit === 0) {
            assert.match(message, /\. Upgrade to /);
            assert.doesNotMatch(message, /(?:^|\. )(?:Pause|Remove|Combine) /);
          }
        }
      }
    }
  }
});
