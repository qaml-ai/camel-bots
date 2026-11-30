import { translate as translateText } from "@/i18n";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { FREE_CREDIT_DAYS, REWARDS, freeCreditWords } from "@shared/rewards";

const count = (n: number) => n.toLocaleString("en-US");
/** The free credits page (web/src/pages/free-credits.tsx). */
export const FREE_CREDITS_COPY = {
  /** The one line on the paywall. */
  paywall: { line: `Your bots can earn credits too. You get ${REWARDS.person.credits} for each new person who uses one.`, all: "All the ways to earn" },
  closed: "Free credits aren't open yet.",
  loadFailed: "Couldn't load this page. Refresh to try again.",
  title: "Get free credits",
  lead: "Invite friends and get your bots out there. Credits keep camel-builder and your bots going after their free AI runs out.",
  earned: (credits: number) => translateText(`You've earned {value1} ${freeCreditWords(credits)} so far.`, { value1: String(count(credits)) }),
  waiting: (credits: number) => translateText("{value1} more are on the way. We'll add them next month.", { value1: String(count(credits)) }),
  firstBot: "Publish your first bot to start earning.",
  makeBot: "Make a bot",
  publishBot: "Publish my bot",
  footer: () => translateText("Credits you earn here last {value1} days and have no cash value.", { value1: String(FREE_CREDIT_DAYS) }),
  terms: "Terms",
  invite: {
    title: "Invite a friend",
    tag: `+${REFERRAL_CREDITS} each`,
    line: `You each get ${REFERRAL_CREDITS} credits when they make a new camelBot account and send their first message. You each get ${REWARDS.friend_bot.credits} more when they publish their first bot.`,
    friends: (n: number) => translateText("See your friends ({value1})", { value1: String(n) }),
    justLink: "Copy just the link",
  },
  people: {
    title: "Get people using your bots",
    tag: `+${REWARDS.person.credits} a person`,
    line: `You get ${REWARDS.person.credits} ${freeCreditWords(REWARDS.person.credits)} the first time someone else runs a command, presses a button or talks to one of your bots. Each person counts once. Try it with friends, or add your bot to another server.`,
    month: (n: number, cap: number) => translateText("People this month: {value1} (up to {value2})", { value1: String(n), value2: String(cap) }),
    full: (date: string) => translateText("That's the most for this month. Your count starts again on {value1}.", { value1: String(date) }),
  },
  servers: {
    title: "Get your bot used in a bigger server",
    tag: `+${REWARDS.server.credits} a server`,
    line: `You get ${REWARDS.server.credits} credits the first time someone else uses your bot in a server with ${REWARDS.server.minMembers} or more people. Each server counts once.`,
    month: (n: number, cap: number) => translateText("Servers this month: {value1} (up to {value2})", { value1: String(n), value2: String(cap) }),
    so: (names: string[], others: number) => translateText("So far: {value1}{value2}", { value1: String(names.join(", ")), value2: String((others ? translateText(" and {value1} more", { value1: String(others) }) : "")) }),
    full: (date: string) => translateText("That's the most for this month. Your count starts again on {value1}.", { value1: String(date) }),
  },
  makers: {
    title: "Inspire someone to make a bot",
    tag: `+${REWARDS.maker.credits} a person`,
    line: `You get ${REWARDS.maker.credits} credits when someone who used your bot publishes a bot of their own.`,
    month: (n: number, cap: number) => translateText("People this month: {value1} (up to {value2})", { value1: String(n), value2: String(cap) }),
  },
  code: {
    title: "Have a code?",
    line: "We post codes for free credits in the",
    server: "camelAI Discord",
    label: "Your code",
    placeholder: "Enter your code",
    button: "Add credits",
    added: (credits: number) => `${translateText("{value1} credits added to your balance.", { value1: String(count(credits)) })} ${translateText("They last {value1} days.", { value1: String(FREE_CREDIT_DAYS) })}`,
    soon: (credits: number) => translateText("That worked. We'll add your {value1} credits soon.", { value1: String(count(credits)) }),
    failed: "Couldn't add that code. Try again.",
    refused: {
      unknown_code: "That code doesn't work. Check the spelling and try again.",
      expired_code: "That code has ended. Look for a new one in the camelAI Discord.",
      code_monthly: "You already used a code this month. You can use another one next month.",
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
