import { CREATORS } from "@shared/creators";
import { FREE_TIER } from "@shared/free-tier";
import { REFERRAL_CREDITS } from "@shared/referral-copy";
import { REWARDS } from "@shared/rewards";
import { useI18n } from "@/i18n";


/** The creator page (web/src/pages/creators.tsx) and the places that lead to it. */
export const CREATOR_WORDS = {
  loadFailed: "Couldn't load this page. Refresh to try again.",
  closed: "Creator accounts aren't open yet.",
  removed: { title: "Your creator account has ended", line: "Use Get help if that looks wrong." },
  offer: {
    title: "Post videos, get 5 times the free AI",
    lead: "Post a video about camelBot each week and get much higher limits. You don't need a big following.",
  },
  tiles: [
    { amount: "5 times the free AI", what: "a day for camel-builder", note: "Includes the free AI on your first two days.", ended: "Your standard free AI applies for now." },
    { amount: "5 times the free AI", what: "a day shared by your bots", note: "Resets at midnight UTC.", ended: "Your standard free AI applies for now." },
  ],
  /** The tiles while free AI is monthly (/api/me's credits.freePeriod): one pool for camel-builder and the bots. */
  monthlyTiles: [
    { amount: `${FREE_TIER.creatorMultiplier} times the free AI`, what: "for camel-builder and your bots", note: "Shared by all of them.", ended: "Your standard free AI applies for now." },
    { amount: `${(FREE_TIER.creatorMultiplier * FREE_TIER.monthlyCredits).toLocaleString("en-US")} credits`, what: "every month", note: "Comes back at 00:00 UTC on the 1st.", ended: "Your standard free AI applies for now." },
  ],
  how: {
    title: "How it works",
    steps: [
      "Post a video about camelBot, anywhere people watch videos.",
      "Apply here with the link. We watch every video and tell you in a DM from camelBot.",
      `Once you're in, add a new video each week. We watch each one, and approving it keeps your higher limits on for ${CREATORS.weekDays} more days.`,
    ],
  },
  /**
   * What every video needs: the team checks them when it watches. Each a title and one line, as rows; `item` is the
   * same in a few words, for a creator who comes back each week. The code is theirs only once they're in (`later`).
   */
  basics: {
    title: "Every video needs",
    line: "We check these when we watch. A video without them may not count.",
    say: { item: "Say camelBot is a Discord bot builder", title: "Say camelBot is a Discord bot builder", line: "Out loud or on screen, in the language you post in." },
    tag: { item: "Tag @usecamelAI", title: "Tag @usecamelAI", line: "In your caption. We're @usecamelAI on TikTok, YouTube, Instagram and X." },
    ad: { item: "#ad or #sponsored", title: "Add #ad or #sponsored", line: "At the start of your caption, so it isn't hidden behind “more”. If the app you post on has a paid partnership label, turn it on too." },
    code: { item: "Your code in the caption", title: "Put your code in your caption", line: (code: string) => `Use your code, ${code}, or your link. The ready-made caption has both. You earn credits when people start building with it.` },
    /** Before approval: the code only works once they're in, and the first video is posted before they apply. */
    later: { tag: "Once you're in", line: "Your code works once we approve you. Your first video doesn't need it." },
    caption: {
      title: "Ready-made caption",
      /** Before approval there's no code that works yet. */
      before: "#ad Made with camelBot, the Discord bot builder by @usecamelAI 🐫",
      live: (code: string, link: string) => `#ad Made with camelBot, the Discord bot builder by @usecamelAI 🐫 Use code ${code} for ${REFERRAL_CREDITS} free credits: ${link}`,
      /** Under the caption: what it covers, and the one basic it can't. */
      covers: "It has @usecamelAI and #ad. You still need to say camelBot is a Discord bot builder in your video.",
      coversLive: "It has @usecamelAI, #ad and your code. You still need to say camelBot is a Discord bot builder in your video.",
      /** What a screen reader hears for the box's Copy. */
      copy: "Copy caption",
    },
    /** Opens the four rows in place of the short list, and closes them. */
    more: "Details",
    less: "Hide",
  },
  /** How to make a video worth watching: tips, not rules. The beats in order, then two habits. */
  recipe: {
    title: "Make it worth watching",
    line: "Tips, not rules. The best videos show a bot, how you made it and what it does.",
    /** Where the tips are folded (a creator who comes back each week), the row that opens them. */
    tips: "See the tips",
    /** The beats before the last, which depends on whether they're in. */
    beats: [
      { title: "Open with the best moment", line: "In the first 2 seconds, show your bot doing its funniest or most useful thing." },
      { title: "Show how you made it", line: "Record your screen while you tell camelBot your idea. Speed up the part where it builds." },
      { title: "Show it working", line: "Use it in your server, with real messages and replies." },
    ],
    /** The last beat once they're in, with their code. */
    last: { title: "End with your code", line: (code: string) => `Say camelBot is a Discord bot builder. Then say your code, ${code}, or your link.` },
    /** The last beat before approval, with no code to say yet. */
    lastBefore: { title: "End with camelBot", line: "Say camelBot is a Discord bot builder. Once you're in, say your code too." },
    /** Two habits, each a short lead and the rest of its sentence, in one compact row. */
    habits: [
      { lead: "Explain as you go.", line: "Talk, or add words on screen." },
      { lead: "Skip slideshows of screenshots.", line: "They don't show camelBot working." },
    ],
    /** An example, the beats as a 30-second video: what to say (quoted) and what to show, at each time. */
    script: {
      title: "See an example script",
      lines: [
        { at: "0:00", say: "I made a Discord bot that roasts my friends when they're late.", show: "Show a roast landing in chat." },
        { at: "0:03", say: "I just told camelBot what I wanted.", show: "Record your screen as you type the idea. Speed up the part where it builds." },
        { at: "0:15", show: "Show your friends trying it in your server." },
      ] as { at: string; say?: string; show: string }[],
      end: "0:25",
      /** The last line: with their link once they're in, else the site. */
      sayLive: (link: string) => `camelBot is a Discord bot builder. Go to ${link} for ${REFERRAL_CREDITS} free credits.`,
      sayBefore: (host: string) => `camelBot is a Discord bot builder. Make your own at ${host}.`,
    },
  },
  /** Each idea a short title and one line: the titles are what someone skims. */
  ideas: {
    title: "Need a video idea?",
    list: [
      { title: "Make a bot on camera", line: "Describe it in one sentence, then show it working in your server." },
      { title: "Prank your friends", line: "Make a bot that roasts them or joins voice chat, and film what happens." },
      { title: "Let viewers choose", line: "Ask what you should make next, then make it in your next video." },
    ],
  },
  form: {
    title: "Apply",
    profiles: "Where you post",
    profilesHelp: "Pick the app and type your @name, or paste your profile's link. Post your video from one of these profiles. Only one creator can use each profile.",
    platformLabel: (n: number) => `App for profile ${n}`,
    handleLabel: (n: number) => `Profile ${n}`,
    /** Short, so it isn't cut beside the app on a phone. */
    handleHint: "@name",
    otherHint: "Link to your profile",
    addProfile: "Add another profile",
    removeProfile: (n: number) => `Remove profile ${n}`,
    video: "Your video about camelBot",
    videoHint: "tiktok.com/@you/video/…",
    code: "Pick your code",
    codeHint: "YOURCODE",
    codeHelp: (link: string) => `3 to 20 letters and numbers. New people type it, or go to ${link}, and get ${REFERRAL_CREDITS} free credits when they send their first message to camel-builder.`,
    codeFree: (code: string) => `${code} is available.`,
    codeTaken: (code: string) => `Someone already has ${code}.`,
    useCode: (code: string) => `Use ${code}`,
    /** The agreement to the basics: our record that they'll say it's sponsored (`disclosure`). */
    sponsored: "In every video, I'll say camelBot is a Discord bot builder, tag @usecamelAI and add #ad or #sponsored.",
    /** The video is from an account that isn't in the form, with room for it: then a button adds it. */
    notYours: (platform: string, handle: string) => `This video is from ${platform} @${handle}, which isn't in your profiles.`,
    addAccount: (handle: string) => `Add @${handle}`,
    /** Where the refusal was, once the button added the account: the new row may be far up the page. */
    accountAdded: (platform: string, handle: string) => `Added ${platform} @${handle} to your profiles. Now press Apply.`,
    /** The same with every row filled: no room for another. */
    notYoursFull: (platform: string, handle: string) => `This video is from ${platform} @${handle}. You can have ${CREATORS.maxProfiles} profiles here, so change one to ${platform} @${handle}. You can add more once you're in.`,
    send: "Apply",
    sending: "Sending...",
    failed: "Couldn't send that. Try again.",
    refused: {
      bad_social_url: "That profile link doesn't look right. Use one like tiktok.com/@yourname.",
      bad_profiles: "Add at least one profile.",
      bad_profile: "One of your profiles doesn't look right. Type your @name, or paste your profile's link.",
      bad_video_url: "That video link doesn't look right. Copy the video's link and paste it here.",
      bad_code: "Pick another code. It needs 3 to 20 letters and numbers, and can't sound like it's from us.",
      code_taken: "Someone already has that code. Pick another.",
      no_disclosure: "Please agree to the basics every video needs.",
      video_used: "That video is already in. Post a new one.",
      already_applied: "We already have your application. Refresh to see it.",
      not_eligible: "Creator accounts aren't open yet.",
      creator_removed: "Your creator account has ended. Use Get help if that looks wrong.",
      rate_limited: "Too many tries. Wait a minute and try again.",
    } as Record<string, string>,
  },
  declined: { title: "We couldn't approve your last application", again: "Post another video and apply again." },
  /** Above the team's own words with a decision. */
  note: "From the team",
  pending: {
    title: "We got your application",
    lead: "We watch every video. camelBot will DM you with the answer, and it'll show here too.",
    sent: "What you sent",
    profiles: "Your profiles",
    video: "Your video",
    code: "Your code",
    change: "Change it",
    withdraw: "Withdraw",
    withdrawing: "Withdrawing...",
    withdrawFailed: "Couldn't withdraw it. Try again.",
    /** Before withdrawing, which can't be taken back: their code and profiles go free and their place in line goes. */
    confirm: { title: "Withdraw your application?", line: "Your code and profiles will be free for others to take." },
    editTitle: "Change your application",
    save: "Save changes",
    cancel: "Cancel",
  },
  approved: {
    title: "You're a creator",
    lead: (date: string) => `Your higher limits run until ${date}. Add your next video by then to keep them.`,
    waiting: (date: string) => `Your higher limits run until ${date}. We're watching your new video, and camelBot will DM you when we're done.`,
    /** Past their date, with a video added before it: limits stay on until we decide. */
    held: "We're watching your new video. Your higher limits stay on until we're done, and camelBot will DM you.",
  },
  ended: {
    title: "Your higher limits ended",
    lead: "Add a new video. Once we approve it, your higher limits are back on for a week. Your code still works.",
    waiting: "We're watching your new video. Once we approve it, your higher limits are back on for a week.",
  },
  code: {
    title: "Your code",
    line: `Only new accounts can use it, in their first ${CREATORS.codeWindowDays} days. They get ${REFERRAL_CREDITS} free credits when they send their first message to camel-builder. They type it on the free credits page, or use your link.`,
    /** The button's word, as Discord's invite box has it; the full names below are what a screen reader hears. */
    button: "Copy",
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
    invites: `You still earn invite credits too. You get ${REFERRAL_CREDITS} for each person who starts building, for up to 10 people a month. You get ${REWARDS.friend_bot.credits} more when they publish a bot.`,
  },
  videos: {
    title: "Your videos",
    line: `Each approved video keeps your higher limits on for ${CREATORS.weekDays} more days.`,
    /**
     * After the line, only while their limits run: with nothing waiting, what adding the next one early does; with a
     * video waiting (added before the date, so it holds them), that it does. The header has the date.
     */
    early: "If you add the next one before they end, they stay on while we watch it.",
    held: "Your limits stay on while we watch it.",
    label: "Link to your new video",
    hint: "Paste your video's link",
    add: "Add video",
    /** In place of the form while a video waits: one at a time. */
    oneAtATime: "You can add your next video once we've watched this one.",
    /** The same, while the waiting video added an account to their profiles. */
    checkAccount: (handle: string) => `We'll check @${handle} is yours when we watch this one. You can add your next video after that.`,
    /** A video from an account that isn't on their profiles: in place of the error line, until they answer. */
    ask: {
      title: (handle: string, platform: string) => `This video is from @${handle} on ${platform}`,
      line: (code: string) => `Is that your account too? We'll check when we watch it. Saying your code, ${code}, in the video shows it's you.`,
      yes: "Yes, it's mine",
      no: "No",
      /** After No, in grey: nothing went wrong. */
      notMine: "Only videos from your own accounts count. Paste one of yours.",
    },
    older: (n: number) => `Show ${n} older videos`,
    fewer: "Show fewer",
    adding: "Adding...",
    waiting: "Waiting",
    approved: "Approved",
    notCounted: "Not counted",
    failed: "Couldn't add that. Try again.",
    refused: {
      bad_video_url: "That link doesn't look right. Copy the video's link and paste it here.",
      video_used: "That video is already in. Post a new one.",
      video_waiting: "Your last video is still waiting for us. You can add the next one once we've watched it.",
      creator_state: "Refresh the page and try again.",
      rate_limited: "Too many tries. Wait a minute and try again.",
    } as Record<string, string>,
  },
  /** Another creator has the account, when adding a video or applying. `help` is the Get help button, set in the sentence. */
  profileTaken: (handle: string, platform: string, help: string) => `Another creator already has @${handle} on ${platform}. If it's really yours, tell us with ${help}.`,
  getHelp: "Get help",
  footer: "Higher limits and free credits have no cash value. We can change or end this program at any time.",
  terms: "Terms",
  /** The card on the free credits page. */
  card: {
    offer: {
      title: "Post videos, get 5 times the free AI",
      tag: "5 times the free AI",
      line: `Post a video about camelBot each week and get ${FREE_TIER.creatorMultiplier} times the free AI for camel-builder and your bots. You don't need a big following.`,
      button: "See how it works",
    },
    declined: { title: "Your creator application", line: "We couldn't approve your last one. Post another video and apply again.", button: "Apply again" },
    pending: { title: "Your creator application", line: "We're watching your video. camelBot will DM you with the answer.", button: "See my application" },
    approved: { title: "You're a creator", tag: "5 times the free AI", line: (code: string, date: string) => `Your code is ${code}. Your higher limits run until ${date}.`,
      held: (code: string) => `Your code is ${code}. We're watching your new video.`, button: "Add a video" },
    ended: { title: "Your creator limits ended", line: "Add a new video. Once we approve it, your higher limits are back on for a week.", button: "Add a video" },
  },
  /** The paywall's one line, in place of the bots' line, for someone who can apply. */
  paywall: { line: `Make videos? Creators get ${FREE_TIER.creatorMultiplier} times the free AI.`, all: "See how" },
};

type T = (source: string, values?: Record<string, string | number>) => string;
function localize(value: unknown, t: T): unknown {
  if (typeof value === "string") return t(value);
  if (Array.isArray(value)) return value.map(item => localize(item, t));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, localize(item, t)]));
  return value;
}

/** Return translated creator copy, formatting runtime values with the selected locale. */
export function useCreatorCopy() {
  const { t, number } = useI18n();
  const words = localize(CREATOR_WORDS, t) as typeof CREATOR_WORDS;
  words.how.steps[2] = t("Once you're in, add a new video each week. We watch each one, and approving it keeps your higher limits on for {days} more days.", { days: number(CREATORS.weekDays) });
  words.basics.code.line = code => t("Use your code, {code}, or your link. The ready-made caption has both. You earn credits when people start building with it.", { code });
  words.recipe.last.line = code => t("Say camelBot is a Discord bot builder. Then say your code, {code}, or your link.", { code });
  words.basics.caption.live = (code, link) => t("#ad Made with camelBot, the Discord bot builder by @usecamelAI 🐫 Use code {code} for {credits} free credits: {link}", { code, link, credits: number(REFERRAL_CREDITS) });
  words.recipe.script.sayLive = link => t("camelBot is a Discord bot builder. Go to {link} for {credits} free credits.", { link, credits: number(REFERRAL_CREDITS) });
  words.recipe.script.sayBefore = host => t("camelBot is a Discord bot builder. Make your own at {host}.", { host });
  words.form.platformLabel = n => t("App for profile {n}", { n });
  words.form.handleLabel = n => t("Profile {n}", { n });
  words.form.removeProfile = n => t("Remove profile {n}", { n });
  words.form.codeHelp = link => t("3 to 20 letters and numbers. New people type it, or go to {link}, and get {credits} free credits when they send their first message to camel-builder.", { link, credits: number(REFERRAL_CREDITS) });
  words.form.codeFree = code => t("{code} is available.", { code });
  words.form.codeTaken = code => t("Someone already has {code}.", { code });
  words.form.useCode = code => t("Use {code}", { code });
  words.form.notYours = (platform, handle) => t("This video is from {platform} @{handle}, which isn't in your profiles.", { platform, handle });
  words.form.addAccount = handle => t("Add @{handle}", { handle });
  words.form.accountAdded = (platform, handle) => t("Added {platform} @{handle} to your profiles. Now press Apply.", { platform, handle });
  words.form.notYoursFull = (platform, handle) => t("This video is from {platform} @{handle}. You can have {max} profiles here, so change one to {platform} @{handle}. You can add more once you're in.", { platform, handle, max: number(CREATORS.maxProfiles) });
  words.profileTaken = (handle, platform, help) => t("Another creator already has @{handle} on {platform}. If it's really yours, tell us with {help}.", { handle, platform, help });
  words.approved.lead = date => t("Your higher limits run until {date}. Add your next video by then to keep them.", { date });
  words.approved.waiting = date => t("Your higher limits run until {date}. We're watching your new video, and camelBot will DM you when we're done.", { date });
  words.code.line = t("Only new accounts can use it, in their first {days} days. They get {credits} free credits when they send their first message to camel-builder. They type it on the free credits page, or use your link.", { days: number(CREATORS.codeWindowDays), credits: number(REFERRAL_CREDITS) });
  words.numbers.invites = t("You still earn invite credits too. You get {credits} for each person who starts building, for up to 10 people a month. You get {botCredits} more when they publish a bot.", { credits: number(REFERRAL_CREDITS), botCredits: number(REWARDS.friend_bot.credits) });
  words.videos.line = t("Each approved video keeps your higher limits on for {days} more days.", { days: number(CREATORS.weekDays) });
  words.videos.older = n => t("Show {n} older videos", { n: number(n) });
  words.videos.checkAccount = handle => t("We'll check @{handle} is yours when we watch this one. You can add your next video after that.", { handle });
  words.videos.ask.title = (handle, platform) => t("This video is from @{handle} on {platform}", { handle, platform });
  words.videos.ask.line = code => t("Is that your account too? We'll check when we watch it. Saying your code, {code}, in the video shows it's you.", { code });
  words.monthlyTiles = [
    { amount: t("5 times the free AI"), what: t("for camel-builder and your bots"), note: t("Shared by all of them."), ended: t("Your standard free AI applies for now.") },
    { amount: t("{credits} credits", { credits: number(FREE_TIER.creatorMultiplier * FREE_TIER.monthlyCredits) }), what: t("every month"), note: t("Comes back at 00:00 UTC on the 1st."), ended: t("Your standard free AI applies for now.") },
  ];
  words.card.offer.tag = t("5 times the free AI");
  words.card.offer.line = t("Post a video about camelBot each week and get 5 times the free AI for camel-builder and your bots. You don't need a big following.");
  words.card.approved.tag = t("5 times the free AI");
  words.card.approved.line = (code, date) => t("Your code is {code}. Your higher limits run until {date}.", { code, date });
  words.card.approved.held = code => t("Your code is {code}. We're watching your new video.", { code });
  words.paywall.line = t("Make videos? Creators get 5 times the free AI.");
  return words;
}
