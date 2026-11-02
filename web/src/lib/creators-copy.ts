import { CREATOR_DAILY_CREDITS as DAILY, CREATORS } from "@shared/creators";
import { creditsOfCostUsd } from "@shared/paywall";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { REWARDS } from "@shared/rewards";

/** What everyone else gets a day: production's BUILDER_DAILY_USD and AI_DAILY_USD, $1 each. */
const EVERYONE = Math.round(creditsOfCostUsd(1));

/** The creator page (web/src/pages/creators.tsx) and the places that lead to it. */
export const CREATOR_WORDS = {
  loadFailed: "Couldn't load this page. Refresh to try again.",
  closed: "Creator accounts aren't open yet.",
  locked: "Creator accounts open up after you've used camelBot for a few days and published a bot.",
  removed: { title: "Your creator account has ended", line: "Use Get help if that looks wrong." },
  offer: {
    title: "Post videos, get 5× the free AI",
    lead: "Make videos about camelBot. While they bring in new people, you get much higher limits. You don't need a big following.",
  },
  tiles: [
    { credits: DAILY, what: "a day for camel-builder", note: `Everyone else gets ${EVERYONE}` },
    { credits: DAILY, what: "a day for each bot", note: `Everyone else gets ${EVERYONE}` },
  ],
  how: {
    title: "How it works",
    steps: [
      "Post a video about camelBot, anywhere people watch videos.",
      "Apply here with the link. We watch every video and tell you in a DM from camelBot.",
      `You get ${CREATORS.startDays} days of higher limits. Each new person who makes a bot with your code adds ${CREATORS.daysPerMaker} more.`,
    ],
  },
  ideas: {
    title: "Need a video idea?",
    list: [
      "Make a bot on camera. Describe it in one sentence, then show it working in your server.",
      "Prank your friends. Make a bot that roasts them or joins voice chat, and film what happens.",
      "Let viewers choose. Ask what you should make next, then make it in your next video.",
    ],
    every: "In every video",
    say: (link: string) => `Say your link out loud. People can type it, even where you can't post one: "Go to ${link} for ${REFERRAL_CREDITS} free credits."`,
    sponsored: "Say it's sponsored. Add #ad, or say you get free credits for posting.",
  },
  form: {
    title: "Apply",
    profile: "Your profile",
    profileHint: "https://www.tiktok.com/@yourname",
    video: "Your video about camelBot",
    videoHint: "https://www.tiktok.com/@yourname/video/...",
    code: "Pick your code",
    codeHint: "YOURCODE",
    codeHelp: (link: string) => `3 to 20 letters and numbers. New people type it, or go to ${link}, and get ${REFERRAL_CREDITS} free credits.`,
    sponsored: "I'll say my videos are sponsored, with #ad or by saying I get free credits for them.",
    send: "Apply",
    sending: "Sending...",
    failed: "Couldn't send that. Try again.",
    refused: {
      bad_social_url: "That profile link doesn't look right. Paste the whole link, starting with https://",
      bad_video_url: "That video link doesn't look right. Paste the whole link, starting with https://",
      bad_code: "Pick another code. It needs 3 to 20 letters and numbers, and can't sound like it's from us.",
      code_taken: "Someone already has that code. Pick another.",
      no_disclosure: "Please agree to say your videos are sponsored.",
      already_applied: "We already have your application. Refresh to see it.",
      not_eligible: "Creator accounts open up after you've used camelBot for a few days and published a bot.",
      creator_removed: "Your creator account has ended. Use Get help if that looks wrong.",
      rate_limited: "Too many tries. Wait a minute and try again.",
    } as Record<string, string>,
  },
  declined: { title: "We couldn't approve your last application", again: "Post another video and apply again." },
  pending: {
    title: "We got your application",
    lead: "We watch every video. camelBot will DM you with the answer, and it'll show here too.",
    sent: "What you sent",
    profile: "Your profile",
    video: "Your video",
    code: "Your code",
  },
  approved: {
    title: "You're a creator",
    lead: (date: string) => `Your higher limits run until ${date}.`,
  },
  ended: {
    title: "Your higher limits ended",
    lead: `Your code still works. The next new person who makes a bot with it turns them back on for ${CREATORS.daysPerMaker} days.`,
  },
  code: {
    title: "Your code",
    line: `New people who use it get ${REFERRAL_CREDITS} free credits. They type it on the free credits page, or use your link.`,
    copy: "Copy code",
    copyLink: "Copy link",
    copied: "Copied",
    copyFailed: "Couldn't copy. Select it and copy it yourself.",
  },
  numbers: {
    title: "How your videos are doing",
    views: "Views of your link",
    signups: "Signed up",
    makers: "Made a bot",
    keep: `Each new person who makes a bot with your code adds ${CREATORS.daysPerMaker} days, up to ${CREATORS.maxDaysAhead} days ahead. Without one, your limits end on their date.`,
    invites: `You still earn invite credits too. ${REFERRAL_CREDITS} when someone signs up, up to 10 a month, and ${REWARDS.friend_bot.credits} when they publish a bot, with no limit.`,
  },
  footer: "Higher limits and free credits have no cash value. We can change or end this program at any time.",
  terms: "Terms",
  /** The card on the free credits page. */
  card: {
    offer: {
      title: "Post videos, get 5× the free AI",
      tag: `${DAILY} a day`,
      line: `Creators get ${DAILY} credits a day for camel-builder and for each bot, while their videos bring in new people. You don't need a big following.`,
      button: "See how it works",
    },
    declined: { title: "Your creator application", line: "We couldn't approve your last one. Post another video and apply again.", button: "Apply again" },
    pending: { title: "Your creator application", line: "We're watching your video. camelBot will DM you with the answer.", button: "See my application" },
    approved: { title: "You're a creator", tag: `${DAILY} a day`, line: (code: string, date: string) => `Your code is ${code}. Your higher limits run until ${date}.`, button: "See my numbers" },
    ended: { title: "Your creator limits ended", line: `Your code still works. The next new person who makes a bot with it turns them back on for ${CREATORS.daysPerMaker} days.`, button: "See my numbers" },
  },
  /** The paywall's one line, in place of the bots' line, for someone who can apply. */
  paywall: { line: `Make videos? Creators get ${DAILY} free credits a day.`, all: "See how" },
};
