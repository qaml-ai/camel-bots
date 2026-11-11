/** The referral program's words (docs/referrals.md), for the web app, /camel invite and the reward notices. */
import { FREE_CREDIT_DAYS, REWARDS } from "./rewards.ts";
export const REFERRAL_CREDITS = 25;
export const REFERRAL_COPY = {
  closed: "Invites aren't open yet.",
  menu: "Get free credits",
  updates: "Free credit updates",
  updatesHelp: "A DM from camelBot when you earn free credits.",
  loadFailed: "Couldn't load your invites. Refresh to try again.",
  copyFailed: "Couldn't copy. Select the link and copy it yourself.",
  copied: "Copied",
  month: (n: number) => `Friends this month: ${n} (up to 10)`,
  statuses: (credits: number) => ({ pending: "Waiting", granted: `Earned you ${credits} credits`, waiting_budget: "Earned (added next month)", capped: "Past this month's 10", expired: "Past this month's 10" }),
  cap: (date: string) => `You've earned credits for 10 friends this month. Friends who start building now still get their ${REFERRAL_CREDITS} credits. Your count starts again on ${date}.`,
  terms: "Terms",
  heading: (name: string) => `${name} invited you to camelBot`,
  creatorHeading: (name: string) => `Get ${REFERRAL_CREDITS} free credits from ${name}`,
  body: `Describe a Discord bot and camel-builder makes it. Sign in with Discord and send your first message to get ${REFERRAL_CREDITS} free credits for camel-builder and your bots.`,
  preview: `Sign up and send your first message to get ${REFERRAL_CREDITS} free credits to make a Discord bot. Just describe what it should do.`,
  invalid: "This invite link doesn't work any more. You can still sign up, free.",
  existing: "You already have a camelBot account, so this invite can't add credits. Invites are for new accounts.",
  open: "Open camelBot", signIn: "Sign in with Discord",
  welcome: {
    pending: (name: string, credits = REFERRAL_CREDITS) => `Welcome! You and ${name} each get ${credits} credits when you send your first message to camel-builder.`,
    granted: (name: string, credits = REFERRAL_CREDITS) => `Welcome! ${name}'s invite added ${credits} credits to your balance. They last ${FREE_CREDIT_DAYS} days.`,
    deferred: (name: string, credits = REFERRAL_CREDITS) => `Welcome! Your ${credits} credits from ${name}'s invite arrive next month.`,
    waiting: (name: string, credits = REFERRAL_CREDITS) => `Welcome! Your ${credits} credits from ${name}'s invite arrive next month.`,
  },
  description: `Invite friends: you both get ${REFERRAL_CREDITS} credits when they start building`,
  discordIneligible: "Publish a bot first, then `/camel invite` gives you a link to invite friends.",
  discord: (url: string, _waiting: number, month: number) => `**Invite friends to camelBot**\nYour link: ${url}\nWhen a friend makes a new camelBot account with it and sends their first message, you each get ${REFERRAL_CREDITS} credits. You each get ${REWARDS.friend_bot.credits} more when they publish their first bot. Up to 10 friends a month.\nEarned this month: ${month} of 10`,
  reward: (friend: string, n: number, credits: number) => `**${friend} started building with your link** — ${credits} credits added to your balance (${n}/10 this month). They last ${FREE_CREDIT_DAYS} days.`,
  tenth: (friend: string, date: string, credits: number) => `**${friend} started building with your link** — ${credits} credits added. They last ${FREE_CREDIT_DAYS} days. That's 10 this month, the most a month earns: friends who start building with your link until ${date} still get their ${REFERRAL_CREDITS} credits, but you won't earn for them.`,
  late: " (from last month)",
  /** After the words for a free day used up, in camelBot's DMs: /camel invite is Discord's. */
  dayUsed: `Or invite a friend with \`/camel invite\`: you both get ${REFERRAL_CREDITS} credits when they start building.`,
  /** The paywall's invite, and the same box on the invites page. */
  invite: {
    title: `Get ${REFERRAL_CREDITS} free credits`,
    line: `Invite a friend who's new here. You each get ${REFERRAL_CREDITS} when they start building.`,
    lockedTitle: `Invite friends, get ${REFERRAL_CREDITS} free credits`,
    locked: `Publish your first bot to get your link. Then you and each friend you invite get ${REFERRAL_CREDITS}.`,
    message: (link: string) => `I made a Discord bot just by describing it. Try camelBot with my link and we both get ${REFERRAL_CREDITS} free credits. ${link}`,
    label: "What your friend gets",
    copy: "Copy invite", copied: "Copied", share: "Share invite",
    terms: "Terms",
    or: "or", buy: "Or buy credits",
  },
};
export const referralDate = (date: string) => new Date(`${date}T00:00:00Z`).toLocaleDateString("en-US", { month: "long", day: "numeric", timeZone: "UTC" });
