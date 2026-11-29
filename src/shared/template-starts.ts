/**
 * Template starts: a camelai.com page's link (`/new?for=<slug>`) that makes the person's bot from a template the moment
 * they sign in, instead of the create flow's steps (docs/template-starts.md). Each entry is one page: the templates the
 * bot is made from, the words used to suggest its name and picture, and camel-builder's opening message in the chat,
 * with one question answered by a tap. A tap sends the answer's `message` as the person's own words.
 *
 * The words: plain, short and upbeat, like the start screens'. Say what the bot does the moment it's made, from its
 * template's README; never claim what it can't, and stay silent about limits. `{name}` is the bot's name.
 *
 * A slug with no entry here opens the create flow, as before. Pages whose template only partly fits (Roblox: the
 * template links accounts and gives rank roles, the page sells SSU votes and shifts) ask what to add first, so the
 * answer builds what the page promised.
 *
 * No imports: the web app imports this file too, as `@shared/template-starts`.
 */

/** One tap: `label` on the button, `message` sent as the person's words. */
export interface StartAnswer {
  id: string;
  label: string;
  message: string;
}

export interface TemplateStart {
  /** Catalog ids (templates/catalog), each offered. */
  templates: string[];
  /** A first test-channel reply. Command names are the manifest's, without the bot-name prefix. */
  demo?: { kind: "command"; command: string; options?: Record<string, string | number | boolean> }
    | { kind: "message"; content: string }
    | { kind: "member"; action: "join"; as?: "alex" | "sam" };
  /** What the bot's suggested name, picture and short description are made from. */
  seed: string;
  /** The bot's name, numbered when the person has a bot by that name. */
  name?: string;
  /** The bot's picture, one of the web's PICTURES; the seed's when another of their bots shows it. */
  emoji?: string;
  /** camel-builder's opening message. */
  title: string;
  body: string;
  /** What to do once it's in a server, when it needs something there. */
  after?: string;
  question: string;
  answers: StartAnswer[];
}

/** The longest each piece may be (template-starts tests hold every entry to them). */
export const TEMPLATE_START_LIMITS = { title: 60, body: 240, after: 140, question: 60, label: 24, message: 300, answers: 4 } as const;

/** The first answer when the link carried the page's picks (`&add=`): its message is their sentences, one a line. */
export const PICKED_ANSWER = { id: "picked", label: "Add what I picked" } as const;

export const TEMPLATE_STARTS: Record<string, TemplateStart> = {
  // camelai.com/discord/voice-bot
  voice: {
    templates: ["voice"],
    seed: "A voice chat bot that joins our voice channel and answers out loud when someone says its name",
    name: "mochi",
    emoji: "🐱",
    title: "Your voice bot is ready",
    body: "Meet Mochi, a cheerful cat. It joins your voice channel when someone comes in, answers out loud when you say \"Mochi\", and looks things up on the web.",
    after: "Once it's in your server, hop into a voice channel and say \"Mochi\".",
    question: "Who should it be?",
    answers: [
      { id: "game-buddy", label: "Game buddy", message: "Make it a funny game buddy that answers game questions while we play." },
      { id: "trivia-host", label: "Trivia host", message: "Make it a trivia host that runs trivia out loud in our voice channel and keeps everyone's score." },
      { id: "dungeon-master", label: "Dungeon Master", message: "Make it a Dungeon Master that runs our D&D game out loud in our voice channel." },
      { id: "pirate", label: "Pirate captain", message: "Make it a grumpy pirate captain who talks with us in our voice channel and stays in character." },
    ],
  },
  // camelai.com/discord/verification-bot
  verification: {
    templates: ["verification"],
    seed: "Post a verify button that gives new members the Verified role",
    name: "gatekeeper",
    emoji: "✅",
    title: "Your verification bot is ready",
    body: "It posts a Verify button that gives new members your Verified role, with an extra check for brand-new accounts and staff review for anyone unclear.",
    after: "Once it's in your server, run its setup in the channel where the Verify button should go. It takes about two minutes.",
    question: "How should people get in?",
    answers: [
      { id: "quiz", label: "A rules quiz", message: "Before they get the Verified role, ask three multiple-choice questions about our rules, and let them try again if they miss one." },
      { id: "question", label: "A quick question", message: "Ask how they found our server in a short form. Give the Verified role when they send it, and post their answer for our staff." },
      { id: "new-accounts", label: "Staff check new accounts", message: "If their Discord account is less than a week old, send them to our staff with Approve and Deny buttons that only moderators can use." },
      { id: "hide-channels", label: "Hide the rest", message: "Make the Verified role for me, and hide our other channels until people have it." },
    ],
  },
  // camelai.com/discord/welcome-bot
  welcome: {
    templates: ["welcome"],
    seed: "Welcome new members with a friendly card and a Say hi button",
    name: "welcomer",
    emoji: "👋",
    title: "Your welcome bot is ready",
    body: "It greets each new member by name with a welcome card, their picture and a Say hi button, in your server's join channel.",
    after: "Once it's in your server, add it to your welcome channel, then run its setup to pick roles, rules and channels.",
    question: "What should I add first?",
    answers: [
      { id: "newcomer-role", label: "Newcomer role", message: "Give new members the Newcomer role, and swap it for Member after a week." },
      { id: "rules-dm", label: "DM the rules", message: "Send each newcomer our rules in a DM." },
      { id: "goodbye", label: "Say goodbye", message: "Post a kind goodbye in the welcome channel when someone leaves." },
      { id: "milestones", label: "Every 100th member", message: "Celebrate every 100th member in #general." },
    ],
  },
  // camelai.com/discord/trivia-bot
  trivia: {
    demo: { kind: "command", command: "play" },
    templates: ["trivia"],
    seed: "Run trivia rounds with answer buttons and keep score",
    name: "quizzy",
    emoji: "🧠",
    title: "Your trivia bot is ready",
    body: "It runs 10-question rounds with answer buttons, from hundreds of built-in questions or AI questions on any topic you name, and keeps a leaderboard.",
    question: "What should I add first?",
    answers: [
      { id: "picture", label: "Picture round", message: "Add a picture round: make a picture with AI for each question and ask what it shows." },
      { id: "champion", label: "Weekly champion", message: "Every Sunday evening, post the week's top players, give the winner the Trivia Champ role, and take it from last week's champion." },
      { id: "own-list", label: "Members send questions", message: "Add a Send a question button that opens a form, and let staff approve each question before it joins the list." },
      { id: "daily", label: "Question of the day", message: "Post a question of the day every morning at 9 with answer buttons, and keep each member's daily streak." },
    ],
  },
  // camelai.com/discord/ticket-bot
  ticket: {
    demo: { kind: "command", command: "panel" },
    templates: ["tickets"],
    seed: "Let members open a support ticket with a button, so staff can answer and close it",
    name: "helpdesk",
    emoji: "🎫",
    title: "Your ticket bot is ready",
    body: "It posts a panel where members open a private ticket for Support, Report a member or Appeal, and pings you in each new one.",
    after: "Once it's in your server, run its panel command in the channel where the panel should go.",
    question: "What other tickets do you need?",
    answers: [
      { id: "partnership", label: "Partnership", message: "Add a Partnership ticket. Its form asks for their server name, an invite link and why they want to team up." },
      { id: "order", label: "Order help", message: "Add an Order help ticket for our shop. Its form asks for the order number and what went wrong." },
      { id: "bug", label: "Bug report", message: "Add a Bug report ticket for our game. Its form asks what happened and the steps to see it." },
      { id: "faq", label: "AI answers first", message: "Have AI answer simple questions first from our FAQ, before staff step in." },
    ],
  },
  // camelai.com/discord/roblox-bot
  roblox: {
    templates: ["roblox"],
    seed: "A Roblox bot that links members' Roblox accounts and gives them roles from our group's ranks",
    name: "roblox",
    emoji: "🎮",
    title: "Your Roblox bot is ready",
    body: "It links members' Roblox accounts and gives them roles from your group's ranks.",
    after: "Once it's in your server, run its setup to pick your group. It takes about two minutes.",
    question: "What should I add first?",
    answers: [
      { id: "ssu", label: "SSU votes", message: "Add SSU votes. When 5 people vote, announce the SSU and mention everyone who voted." },
      { id: "shifts", label: "Shift logs", message: "Add shift logs: officers and firefighters clock in and out, with a weekly leaderboard of hours." },
      { id: "applications", label: "Staff applications", message: "Add staff applications in a form, with Accept and Deny buttons that give the role." },
      { id: "infractions", label: "Infraction log", message: "Add an infraction log: staff give strikes with a reason, each one is posted in #infractions, and /strikes shows anyone's record." },
    ],
  },
  // camelai.com/discord/moderation-bot
  moderation: {
    templates: ["moderation"],
    seed: "A moderation bot that removes scam links, slurs and spam and gives strikes",
    name: "mod",
    emoji: "🛡️",
    title: "Your moderation bot is ready",
    body: "From the first message it removes scam links, slurs, invites and spam, gives strikes that lead to longer timeouts, and asks your staff about anything it isn't sure of.",
    after: "Once it's in your server, add it to all channels so it sees every message.",
    question: "How strict should it be?",
    answers: [
      { id: "relaxed", label: "Relaxed", message: "Make it relaxed. We're a small group of friends, so only act on scams, slurs and threats." },
      { id: "strict", label: "Strict", message: "Make it strict. We're a big public server, so also remove links to sites that aren't on our allowed list, and messages in all caps." },
      { id: "mod-log", label: "Log mod actions", message: "Post each strike, timeout, kick and ban in a #mod-log channel." },
    ],
  },
  // camelai.com/discord/leveling-bot
  leveling: {
    templates: ["leveling"],
    seed: "Members earn XP as they chat and level up",
    name: "levels",
    emoji: "🏆",
    title: "Your leveling bot is ready",
    body: "Members earn XP as they chat and level up, and anyone can check their rank and the leaderboard. Pick reward roles for the levels you like.",
    after: "Once it's in your server, add it to all channels so every message counts.",
    question: "What should I add first?",
    answers: [
      { id: "voice", label: "Voice XP", message: "Members also earn 10 XP for every minute they spend in voice channels." },
      { id: "weekends", label: "Double XP weekends", message: "From Friday 6 pm to Sunday midnight, every message earns double XP, announced in the chat when it starts." },
      { id: "dm", label: "Level-up DMs", message: "When someone levels up, send them a short, friendly DM with their new level and what's next." },
      { id: "art", label: "Milestone art", message: "At levels 10, 25 and 50, make a celebration picture from the member's avatar with AI and post it with their level-up." },
    ],
  },
  // camelai.com/discord/counting-bot
  counting: {
    templates: ["counting"],
    seed: "A counting game in one channel that keeps our high score",
    name: "counter",
    emoji: "🎯",
    title: "Your counting bot is ready",
    body: "Members take turns counting up in one channel. It handles wrong and deleted numbers, gives a save every 100, and keeps records and top counters.",
    after: "Once it's in your server, pick the counting channel in its settings.",
    question: "Add a house rule?",
    answers: [
      { id: "math", label: "Math counts", message: "Math counts too, so 6*7 or 84/2 works as 42." },
      { id: "milestones", label: "Milestone parties", message: "At every hundred, post a big celebration with the new number." },
      { id: "ruiner-role", label: "Ruiner role", message: "Whoever breaks the count gets the Ruined It role for a day." },
    ],
  },
  // camelai.com/discord/dnd-dice-bot
  dnd: {
    demo: { kind: "command", command: "roll", options: { dice: "2d6+3" } },
    templates: ["dice"],
    seed: "Roll dice for our D&D group, with a button to roll again",
    name: "dice",
    emoji: "🎲",
    title: "Your dice bot is ready",
    body: "It rolls dice like 2d6+3, 4d6kh3 or a d20 with advantage, flips coins and picks at random, each with a button to do it again.",
    question: "Add a house rule?",
    answers: [
      { id: "crits", label: "Crits and fumbles", message: "Cheer every natural 20 and groan at every natural 1 on a d20." },
      { id: "initiative", label: "Initiative tracker", message: "Track initiative in each channel: add players with their bonus, roll for everyone, and move through the turns." },
      { id: "sheets", label: "Character sheets", message: "Let each player save their ability scores and skill bonuses in a form, so a stealth check rolls a d20 plus the right bonus and shows the math." },
      { id: "luck", label: "Luck tracker", message: "Remember every d20 roll, and show each player's average, natural 20s and natural 1s." },
    ],
  },
  // camelai.com/discord/logging-bot
  logging: {
    templates: ["logs"],
    seed: "Log edited and deleted messages, joins, leaves and role changes in a log channel",
    name: "logbook",
    emoji: "📝",
    title: "Your logging bot is ready",
    body: "It logs deleted and edited messages with what they said, joins and leaves, role changes, and bans, kicks and timeouts, in a channel you pick.",
    after: "Once it's in your server, pick the log channel in its settings.",
    question: "What should I add first?",
    answers: [
      { id: "history", label: "History for staff", message: "Give staff a /history command that shows anyone's joins, edits and role changes in a private reply." },
      { id: "recap", label: "Morning recap", message: "Post a short recap of yesterday in the log channel every morning at 9." },
      { id: "voice", label: "Voice joins and moves", message: "Log when people join or leave a voice channel, or hop to another one." },
      { id: "invites", label: "Which invite they used", message: "Say which invite each new member used and who made it." },
    ],
  },
  // camelai.com/discord/giveaway-bot
  giveaway: {
    demo: { kind: "command", command: "start", options: { prize: "A mystery prize", duration: "1h" } },
    templates: ["giveaways"],
    seed: "Run giveaways with a join button and draw winners on time",
    name: "giveaways",
    emoji: "🎉",
    title: "Your giveaway bot is ready",
    body: "Start a giveaway with a prize and a time. It posts a Join button with a live entry count, draws the winners fairly and announces them.",
    question: "Add a rule?",
    answers: [
      { id: "boost", label: "Boosters get 2 entries", message: "Members with our Server Booster role get two entries, and each person is told privately how many they have." },
      { id: "role", label: "A role to enter", message: "Only members with the Level 5 role can enter. Tell anyone else privately which role they need." },
      { id: "claim", label: "Claim button", message: "Give the winner a Claim prize button, and log each claim in #staff-log." },
      { id: "dm", label: "DM the winner", message: "Send each winner a DM with the prize and how to claim it." },
    ],
  },
  // camelai.com/discord/economy-bot
  economy: {
    demo: { kind: "command", command: "daily" },
    templates: ["economy"],
    seed: "Server coins with a daily reward, jobs and a role shop",
    name: "coins",
    emoji: "💰",
    title: "Your economy bot is ready",
    body: "Members earn coins with a daily streak, work shifts and chatting, then spend them in a shop of roles and collectibles.",
    question: "What should I add first?",
    answers: [
      { id: "event", label: "Treasure drops", message: "Every few hours, drop a treasure chest in #general with a Grab button. The first person to press it wins 500 coins." },
      { id: "blackjack", label: "Blackjack", message: "Add blackjack against the dealer, with Hit and Stand buttons that play the hand out in one message." },
      { id: "fish", label: "Fishing", message: "Add fishing. Members press Cast to catch a random fish and sell it for coins, and a Fishing Rod from the shop catches rarer fish." },
      { id: "voice", label: "Coins for voice time", message: "Give 20 coins for every 10 minutes someone spends in a voice channel." },
    ],
  },
  // camelai.com/discord/event-bot
  event: {
    templates: ["events"],
    seed: "Plan events with Going and Maybe buttons and a reminder",
    name: "events",
    emoji: "📅",
    title: "Your event bot is ready",
    body: "Staff plan events with Going, Maybe and Can't go buttons, and everyone going gets a ping 30 minutes before. Events can repeat every week.",
    question: "What should I add first?",
    answers: [
      { id: "waitlist", label: "Spots and a waitlist", message: "Cap each event at a number of spots. When Going is full, new sign-ups wait in line, and the first in line moves up when a spot opens." },
      { id: "form", label: "Sign-up form", message: "Add a Sign up button that opens a short form for a name and a role to play." },
      { id: "role-thread", label: "Event role and thread", message: "Give everyone going an event role, and open a thread under the post for plans." },
      { id: "poster", label: "AI poster", message: "Make a poster for each event with AI from its title, and put it on the post." },
    ],
  },
};

/** A made bot whose opening card has not yet gone to camel-builder. */
export interface PendingTemplateStart { id: string; bot: string; slug: string; picks: string[]; /** When its bot was made (ISO 8601). */ madeAt?: string }

export const MULTILINGUAL_TEMPLATE_SLUGS = new Set<string>(["voice"]);

export function isEnglishLocale(locale: string | null | undefined): boolean {
  const tag = locale?.trim();
  return !tag || /^en(?:-[a-z0-9]+)?$/i.test(tag);
}

function translationLocale(slug: string, locale?: string | null): string | null {
  return locale && !isEnglishLocale(locale) && !MULTILINGUAL_TEMPLATE_SLUGS.has(slug) ? locale.trim() : null;
}

export function templateStartNeedsBuilder(slug: string, options?: { customization?: string | null; locale?: string | null }): boolean {
  return !!options?.customization?.trim() || translationLocale(slug, options?.locale) !== null;
}

export interface TemplateStartCard {
  id: string; bot: string; slug: string; name: string;
  title: string; body: string; after?: string; question: string;
}

export function templateStartCard(start: Pick<PendingTemplateStart, "id" | "bot" | "slug">, name: string): TemplateStartCard {
  const entry = TEMPLATE_STARTS[start.slug];
  const words = (text: string) => text.replaceAll("{name}", name);
  return { id: start.id, bot: start.bot, slug: start.slug, name, title: words(entry.title), body: words(entry.body),
    ...(entry.after ? { after: words(entry.after) } : {}), question: words(entry.question) };
}

/** Plain lines, including the exact card, so history keeps it even if a page's copy changes later. */
export function templateStartBlock(start: PendingTemplateStart, name: string, picked: boolean, options?: { locale?: string | null }): string {
  const entry = TEMPLATE_STARTS[start.slug], card = templateStartCard(start, name);
  const page = start.slug === "dnd" ? "dnd-dice-bot" : `${start.slug}-bot`;
  const userLocale = options?.locale?.trim() && !isEnglishLocale(options.locale) ? options.locale.trim() : null;
  const translateLocale = translationLocale(start.slug, options?.locale);
  return ["<template-start>", `Id: ${start.id}`, `Bot id: ${start.bot}`, `Slug: ${start.slug}`,
    `Page: camelai.com/discord/${page}`, `Templates: ${entry.templates.join(", ")}`, `Bot: ${name}`,
    ...(userLocale ? [`Locale: ${userLocale}`] : []),
    `Title: ${card.title}`, `Body: ${card.body}`, ...(card.after ? [`After: ${card.after}`] : []),
    `Question: ${card.question}`, ...(picked ? [`Answer: ${PICKED_ANSWER.label}`] : []),
    ...entry.answers.map(answer => `Answer: ${answer.label}`),
    translateLocale
      ? `This bot was just made from these templates and saved, not published. It already works as it is. Build on the copied template files—never remake the bot from scratch. Reply to the user in ${translateLocale} and translate all user-facing Discord strings (slash command descriptions, embeds, replies, button labels, modal labels, and setup prompts) into ${translateLocale} while keeping internal ids, customIds, command option keys, and database schemas intact, and apply any customizations the user asked for.`
      : userLocale
        ? `This bot was just made from these templates and saved, not published. It works as it is. Build on it: change it to what they ask, never remake it. Reply to the user in ${userLocale} and keep user-facing Discord strings in ${userLocale} unless they ask for another language.`
        : "This bot was just made from these templates and saved, not published. It works as it is. Build on it: change it to what they ask, never remake it.",
    "</template-start>"].join("\n");
}

/** Read only the server's leading block; ownWords breaks this shape in anything the person typed. */
export function readTemplateStartBlock(text: string): { card: TemplateStartCard; length: number } | null {
  const match = /^<template-start>\n([\s\S]*?)\n<\/template-start>(?:\n\n|$)/.exec(text);
  if (!match) return null;
  const lines = match[1].split("\n");
  const line = (key: string) => lines.find(line => line.startsWith(`${key}: `))?.slice(key.length + 2);
  const id = line("Id"), bot = line("Bot id"), slug = line("Slug"), name = line("Bot"), title = line("Title"), body = line("Body"), question = line("Question"), after = line("After");
  if (!id || !bot || !slug || !name || !title || !body || !question) return null;
  return { card: { id, bot, slug, name, title, body, question, ...(after ? { after } : {}) }, length: match[0].length };
}
