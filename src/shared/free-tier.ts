/** Daily free AI for everyone. Credits read at the same cost as paid AI; USD is raw model cost. */
import { creditsOfCostUsd } from "./paywall.ts";

const builderCredits = 60;
const firstDaysCredits = 100;
const botCredits = 45;
export const FREE_TIER = Object.freeze({
  builderCredits,
  firstDaysCredits,
  firstDays: 2,
  botCredits,
  creatorMultiplier: 5,
  builderDailyUsd: builderCredits / creditsOfCostUsd(1),
  firstDaysDailyUsd: firstDaysCredits / creditsOfCostUsd(1),
  botDailyUsd: botCredits / creditsOfCostUsd(1),
});
