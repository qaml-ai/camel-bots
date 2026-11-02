import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { REWARDS } from "@shared/rewards";

const count = (n: number) => n.toLocaleString("en-US");
/** The free credits page (web/src/pages/free-credits.tsx). */
export const FREE_CREDITS_COPY = {
  /** The one line on the paywall. */
  paywall: { line: `Your bots can earn credits too. You get ${REWARDS.person.credits} for each new person who uses one.`, all: "All the ways to earn" },
  closed: "Free credits aren't open yet.",
  loadFailed: "Couldn't load this page. Refresh to try again.",
  title: "Get free credits",
  lead: "Invite friends and get your bots out there. Credits keep camel-builder and your bots going after the day's free AI.",
  earned: (credits: number) => `You've earned ${count(credits)} free credits so far.`,
  waiting: (credits: number) => `${count(credits)} more are on the way. We'll add them next month.`,
  firstBot: "Publish your first bot to start earning.",
  makeBot: "Make a bot",
  publishBot: "Publish my bot",
  footer: "Free credits don't expire and have no cash value.",
  terms: "Terms",
  invite: {
    title: "Invite a friend",
    tag: `+${REFERRAL_CREDITS} each`,
    line: `You each get ${REFERRAL_CREDITS} credits when they make a new camelBot account. You each get ${REWARDS.friend_bot.credits} more when they publish their first bot.`,
    friends: (n: number) => `See your friends (${n})`,
    justLink: "Copy just the link",
  },
  people: {
    title: "Get people using your bots",
    tag: `+${REWARDS.person.credits} a person`,
    line: `You get ${REWARDS.person.credits} credits the first time someone else runs a command, presses a button or talks to one of your bots. Each person counts once. Try it with friends, or add your bot to another server.`,
    month: (n: number, cap: number) => `People this month: ${n} (up to ${cap})`,
    full: (date: string) => `That's the most for this month. Your count starts again on ${date}.`,
  },
  servers: {
    title: "Get your bot used in a bigger server",
    tag: `+${REWARDS.server.credits} a server`,
    line: `You get ${REWARDS.server.credits} credits the first time someone else uses your bot in a server with ${REWARDS.server.minMembers} or more people. Each server counts once.`,
    month: (n: number, cap: number) => `Servers this month: ${n} (up to ${cap})`,
    so: (names: string[], others: number) => `So far: ${names.join(", ")}${others ? ` and ${others} more` : ""}`,
    full: (date: string) => `That's the most for this month. Your count starts again on ${date}.`,
  },
  makers: {
    title: "Inspire someone to make a bot",
    tag: `+${REWARDS.maker.credits} a person`,
    line: `You get ${REWARDS.maker.credits} credits when someone who used your bot publishes a bot of their own.`,
    month: (n: number, cap: number) => `People this month: ${n} (up to ${cap})`,
  },
  code: {
    title: "Have a code?",
    line: "We post codes for free credits in the",
    server: "camelAI Discord",
    label: "Your code",
    placeholder: "Enter your code",
    button: "Add credits",
    added: (credits: number) => `${count(credits)} credits added to your balance.`,
    soon: (credits: number) => `That worked. We'll add your ${count(credits)} credits soon.`,
    failed: "Couldn't add that code. Try again.",
    refused: {
      unknown_code: "That code doesn't work. Check the spelling and try again.",
      expired_code: "That code has ended. Look for a new one in the camelAI Discord.",
      already_redeemed: "You've already used this code.",
      code_used_up: "That code has run out. Look for a new one in the camelAI Discord.",
      rewards_blocked: "Your account can't use codes. Use Get help if that looks wrong.",
      code_new_accounts: "Creator codes are for new accounts, so this one can't add credits.",
      code_already_referred: "You've already used an invite or a creator code.",
      own_code: "That's your own code. Share it, and new people get the credits.",
      rate_limited: "Too many tries. Wait a minute and try again.",
    },
  },
};
