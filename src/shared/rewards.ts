/** Earned credits (docs/rewards.md), shared with the web app. No server imports. */
export type RewardsMode = "off" | "team" | "on";
export interface RewardsSettings { mode: RewardsMode; monthlyCredits: number }
export const DEFAULT_REWARDS: RewardsSettings = { mode: "on", monthlyCredits: 1_000_000 };
export const FREE_CREDIT_DAYS = 30;
export const REWARDS = {
  person: { credits: 1, cap: 15 },
  server: { credits: 2, cap: 5, minMembers: 10 },
  maker: { credits: 10, cap: 10 },
  friend_bot: { credits: 25 },
  code: { credits: 25, uses: 1000, days: 14 },
  accountAgeDays: 7,
  noticeDays: 7,
};
/** Singular/plural English source, shared by Discord and translated web copy. */
export const freeCreditWords = (credits: number, more = false) => `${more ? "more " : ""}free credit${credits === 1 ? "" : "s"}`;
export const REWARD_COPY = {
  maker: (credits: number, link: string) => `**Someone who used your bot just published their own.** You earned ${credits} ${freeCreditWords(credits)}. They last ${FREE_CREDIT_DAYS} days. See every way to earn: ${link}`,
  friend_bot: (credits: number, link: string, own: boolean) => own
    ? `**You published your first bot!** You and the friend who invited you each get ${credits} ${freeCreditWords(credits, true)}. They last ${FREE_CREDIT_DAYS} days. See every way to earn: ${link}`
    : `**Your friend published their first bot.** You each get ${credits} ${freeCreditWords(credits, true)}. They last ${FREE_CREDIT_DAYS} days. See every way to earn: ${link}`,
  first: (credits: number, link: string) => `**Your bots just earned you ${credits} ${freeCreditWords(credits)}.** They last ${FREE_CREDIT_DAYS} days. See every way to earn: ${link}`,
  weekly: (credits: number, link: string) => `**Your bots earned you ${credits} ${freeCreditWords(credits, true)} this week.** They last ${FREE_CREDIT_DAYS} days. See every way to earn: ${link}`,
};
