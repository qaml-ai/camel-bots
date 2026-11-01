/** Earned credits (docs/rewards.md), shared with the web app. No server imports. */
export type RewardsMode = "off" | "team" | "on";
export interface RewardsSettings { mode: RewardsMode; monthlyCredits: number }
export const DEFAULT_REWARDS: RewardsSettings = { mode: "on", monthlyCredits: 1_000_000 };
export const REWARDS = {
  person: { credits: 10, cap: 500 },
  server: { credits: 50, cap: 10, minMembers: 10 },
  maker: { credits: 50, cap: 50 },
  friend_bot: { credits: 50 },
  code: { credits: 50, uses: 1000, days: 14 },
  accountAgeDays: 7,
  noticeDays: 7,
};
export const REWARD_COPY = {
  maker: (credits: number, link: string) => `Someone who used your bot published their own. You earned ${credits} free credits! See your rewards: ${link}`,
  friend_bot: (credits: number, link: string, own: boolean) => `${own ? "Your" : "Your friend's"} first published bot earned you ${credits} free credits! See your rewards: ${link}`,
  first: (credits: number, link: string) => `Your bots earned you ${credits} free credits! See your rewards: ${link}`,
  weekly: (credits: number, link: string) => `Your bots earned you ${credits} more free credits. See your rewards: ${link}`,
};
