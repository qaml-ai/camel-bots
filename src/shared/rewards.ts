/** Earned credits (docs/rewards.md), shared with the web app. No server imports. */
export type RewardsMode = "off" | "team" | "on";
export interface RewardsSettings { mode: RewardsMode; monthlyCredits: number }
export const DEFAULT_REWARDS: RewardsSettings = { mode: "on", monthlyCredits: 1_000_000 };
export const REWARDS = {
  person: { credits: 10, cap: 500 },
  server: { credits: 50, cap: 10, minMembers: 10 },
  accountAgeDays: 7,
  noticeDays: 7,
};
export const REWARD_COPY = {
  first: (credits: number, link: string) => `Your bots earned you ${credits} free credits! See your rewards: ${link}`,
  weekly: (credits: number, link: string) => `Your bots earned you ${credits} more free credits. See your rewards: ${link}`,
};
