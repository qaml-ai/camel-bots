/**
 * In the monthly rollout, builder and bot AI share 100 free credits per UTC calendar month with no rollover.
 * A user-specific budget replaces the base. Active creators get at least 500 credits. Paid plans replace the free
 * pool. The three founders get the maximum allowance on every plan.
 * A new Free account gets 125 welcome credits once, expiring 14 days after grant. It must have been created
 * on or after the configured cutoff, or within the preceding 14 days if no cutoff is set. Bot subjects are excluded.
 * Outside the rollout the daily allowances apply. USD allowances measure raw model cost.
 */
import { creditsOfCostUsd } from "./paywall.ts";
import { TIER_LIMITS } from "./tiers.ts";

const builderCredits = 60;
const firstDaysCredits = 100;
const botCredits = 45;
export const FREE_TIER = Object.freeze({
  monthlyCredits: TIER_LIMITS.free.monthlyCredits,
  monthlyUsd: TIER_LIMITS.free.monthlyCredits / creditsOfCostUsd(1),
  welcomeCredits: TIER_LIMITS.free.welcomeCredits,
  welcomeDays: TIER_LIMITS.free.welcomeDays,
  builderCredits,
  firstDaysCredits,
  firstDays: 2,
  botCredits,
  creatorMultiplier: 5,
  builderDailyUsd: builderCredits / creditsOfCostUsd(1),
  firstDaysDailyUsd: firstDaysCredits / creditsOfCostUsd(1),
  botDailyUsd: botCredits / creditsOfCostUsd(1),
});
