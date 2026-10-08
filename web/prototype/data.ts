// Throwaway UI prototype. Everything here is fake data; nothing talks to the
// server, camelRun or Discord. Shapes follow openapi.json (Bot, Binding,
// Version, BotEvent, BotLog) and docs/bot-authoring.md (replies with embeds,
// buttons, selects and reactions).

// draft: never released. live: released and not paused. paused: by its owner.
export type BotStatus = "draft" | "live" | "paused";
export type Behavior = "dice" | "trivia" | "welcome" | "facts" | "hello";
// How the builder has tuned its replies ("make it sound like a pirate").
export type Voice = "plain" | "pirate" | "short" | "excited" | "friendly";
export type Version = { n: number; at: string; commands: string[] };
// A channel the bot is in (openapi Binding). No limits and no expiry.
export type Binding = { guild: string; channel: string };
export type Bot = {
  id: string;
  // Lowercase, also its slash command (`/mochi`) and how people address it.
  name: string;
  emoji: string;
  color: string;
  description: string;
  behavior: Behavior;
  voice: Voice;
  status: BotStatus;
  // The released version (openapi releasedVersion).
  released?: number;
  // The draft differs from the released version (openapi draftChanged).
  changes: boolean;
  versions: Version[];
  channels: Binding[];
  createdAt: string;
  // A sample picture instead of the emoji (prototype only: the API keeps an
  // emoji for bots on Camel's app; own apps have their Discord avatar).
  picture?: string;
  // Its own Discord app (openapi Bot.app): the own Discord bot it answers
  // as. Unset means the shared camel app.
  app?: string;
};

// One of the user's own Discord apps (openapi DiscordApp). One app runs one
// bot; at most MAX_DISCORD_BOTS per account.
// needs_token: Discord stopped accepting its token. disabled: can't be used
// (Discord's or Camel's reason in statusDetail).
export type DiscordBotStatus = "ready" | "needs_token" | "disabled";
export type DiscordBot = {
  id: string;
  // Its bot's name on Discord.
  name: string;
  emoji: string;
  color: string;
  // Its Discord avatar (a sample picture here).
  picture?: string;
  appId: string;
  status: DiscordBotStatus;
  // Discord's Message Content setting: off means it only reads messages that
  // mention it, reply to it, or are DMs.
  messageContent: boolean;
  // "About me" and its custom status on Discord.
  about?: string;
  activity?: string;
};
// A bot's look: an emoji on a colour, or a picture.
export type Look = { emoji: string; color: string; picture?: string };
export type AppChoice = "camel" | "own";
export type FlowStep = "describe" | "app" | "connect" | "name";
// What checking a token found (POST /api/apps/check). Nothing is saved
// until "Create". `id` is set for an app connected before.
export type Found = {
  id?: string;
  name: string;
  look: Look;
  appId: string;
  messageContent: boolean;
  // "Turn it on" was clicked (applied when the bot is created).
  turnOn?: boolean;
  // "Requires OAuth2 Code Grant" is on: adding to servers won't work.
  codeGrant: boolean;
};
// The create flow's choices, kept while going back and forth.
export type Draft = {
  step: FlowStep;
  words: string;
  app: AppChoice;
  found?: Found;
  // Changes on "Name your bot" (unset: the suggestion, or what Discord has).
  camel: { name?: string; look?: Look };
  own: { name?: string; look?: Look };
  // The last token check failed (kept when going back and forth).
  checkFailed?: boolean;
  // "Use my own app" for a bot that exists: only the connect step.
  botId?: string;
};
export type TokenPurpose = "new" | "add" | "replace" | "switch";
export type Gone = { id: string; name: string; emoji: string; color: string };

// A bot's message, as docs/bot-authoring.md describes it.
export type Embed = {
  title?: string;
  description?: string;
  color?: string;
  fields?: { name: string; value: string; inline?: boolean }[];
  footer?: string;
};
export type ButtonStyle = "primary" | "secondary" | "success" | "danger";
export type Component =
  | {
      type: "button";
      id: string;
      label: string;
      style: ButtonStyle;
      emoji?: string;
    }
  | {
      type: "select";
      id: string;
      placeholder: string;
      options: { label: string; value: string }[];
    };
export type Reply = {
  content?: string;
  embeds?: Embed[];
  rows?: Component[][];
  ephemeral?: boolean;
};

// A slash command in a bot's manifest.
export type OptionSpec = {
  name: string;
  description: string;
  type: "string" | "integer" | "user";
  required?: boolean;
};
export type CommandSpec = {
  name: string;
  description: string;
  options?: OptionSpec[];
};

// The dashboard's activity (openapi BotEvent) and logs (BotLog).
export type Activity = {
  id: string;
  at: string;
  kind: "command" | "message" | "interaction" | "schedule";
  name?: string;
  user?: string;
  channel?: string;
  ok: boolean;
  ms: number;
  error?: string;
};
export type LogLine = {
  id: string;
  at: string;
  level: "info" | "warn" | "error";
  message: string;
};

export type EventIcon =
  | "create"
  | "publish"
  | "pause"
  | "connect"
  | "undo"
  | "warn"
  | "discord"
  | "delete";
export type Card =
  | { type: "icon"; botId: string; choice?: number; blocked?: boolean }
  | {
      type: "connect";
      botId: string;
      intro?: boolean;
      more?: boolean;
      result?: string;
    }
  | {
      type: "publish";
      botId: string;
      busy?: boolean;
      version?: number;
    }
  | { type: "pause"; botId: string; mode: "pause" | "resume" }
  | { type: "rollback"; botId: string; version: number }
  | { type: "rename"; botId: string; name: string; from?: string }
  | { type: "which"; request: string; choice?: string }
  | { type: "discord"; botId: string }
  | { type: "delete"; botId: string }
  | { type: "switch"; botId: string }
  // "In Discord, mochi answers as camel. Use my own app instead".
  | { type: "own"; botId: string }
  // Its own app should read ordinary messages: "Turn on Message Content".
  | { type: "content"; botId: string }
  // The servers a bot's own app has to be in (its channels' servers).
  | { type: "servers"; botId: string }
  | {
      type: "token";
      purpose: TokenPurpose;
      botId?: string;
      discordBotId?: string;
      busy?: boolean;
      error?: boolean;
      hint?: boolean;
      result?: string;
    };
export type CardState = "open" | "done" | "cancelled";
export type ChatItem =
  | {
      id: string;
      at: string;
      kind: "text";
      from: "you" | "builder";
      text: string;
    }
  | {
      id: string;
      at: string;
      kind: "event";
      icon: EventIcon;
      text: string;
      actor?: "you";
    }
  // The builder's tool calls in plain words: "Changed its code · Ran 3 checks".
  | {
      id: string;
      at: string;
      kind: "steps";
      steps: string[];
      active: boolean;
      // Folded: "Built mochi · checks passed".
      summary?: string;
    }
  | { id: string; at: string; kind: "card"; state: CardState; card: Card };
// A message in a bot's test channel.
export type PgMessage = {
  id: string;
  at: string;
  from: "you" | "bot" | "system";
  text?: string;
  reply?: Reply;
  // What the bot answered: "used /mochi roll", "clicked Roll again".
  trigger?: string;
  reactions?: string[];
};
// The bot's test data (its preview database), until "Reset test data".
export type Memory = Record<string, number | string>;
export type DashTab = "activity" | "versions" | "channels" | "settings";
export type View =
  | { kind: "home" }
  | { kind: "bot"; botId: string; tab: DashTab }
  // Making a bot: one stepped flow, the same for everyone. Building starts
  // after its last step.
  | { kind: "new"; draft: Draft };
export type Modal =
  | {
      kind: "connect";
      botId: string;
      cardId?: string;
      start: "app" | "pick";
      switching?: boolean;
    }
  | { kind: "delete"; botId: string }
  | { kind: "compare" }
  | null;
export type Settings = {
  demo: boolean;
  discord: "works" | "wait";
  // What checking a token finds.
  token: "works" | "content" | "grant" | "rejects";
  scenario: "returning" | "new";
};
export type State = {
  bots: Bot[];
  discordBots: DiscordBot[];
  // Which servers each Discord app (SHARED, or later an own bot) is in.
  installed: Record<string, string[]>;
  gone: Gone[];
  signedOut: boolean;
  tokenFocus: { id: string; tick: number } | null;
  chat: ChatItem[];
  playground: Record<string, PgMessage[]>;
  memory: Record<string, Memory>;
  activity: Record<string, Activity[]>;
  logs: Record<string, LogLine[]>;
  view: View;
  // The bot the chat is about.
  focus: string | null;
  // Keep the test channel on this bot while chatting.
  pinned: string | null;
  // Phones: the test channel open full screen.
  phoneTry: boolean;
  // Where "Build" leaves the cursor in camel-builder's message box, and a
  // tick that briefly highlights the box.
  composerCaret: number | null;
  glowTick: number;
  builderTyping: boolean;
  botTyping: string | null;
  drafts: Record<string, string>;
  focusTick: number;
  panel: boolean;
  modal: Modal;
  toast: { id: string; text: string } | null;
  settings: Settings;
};

export const USER = { name: "illiana", color: "#eb459e" };
// The shared Discord app every bot answers as (`@camel`).
export const SHARED = "camel";
export const SHARED_NAME = "camel";
export const RESERVED = ["camel", "help", "settings"];
export const MAX_DISCORD_BOTS = 5;
export const PORTAL = "https://discord.com/developers/applications";
// Discord's limits on renaming a bot and changing its picture (later, fake).
export const DISCORD_WAIT = { name: "58 minutes", picture: "4 minutes" };
// Servers you're in; only ones you manage can take a bot.
export const SERVERS: Record<
  string,
  { id: string; color: string; manage: boolean; channels: string[] }
> = {
  "Cozy Corner": {
    id: "900000000000000001",
    color: "#c99a2e",
    manage: true,
    channels: ["general", "bot-playground", "memes", "announcements"],
  },
  "Dice Goblins": {
    id: "900000000000000002",
    color: "#5865f2",
    manage: true,
    channels: ["tavern", "dice-tower", "off-topic"],
  },
  "Study Hall": {
    id: "900000000000000003",
    color: "#3ba55c",
    manage: true,
    channels: ["general", "homework-help"],
  },
  "Pixel Pals": {
    id: "900000000000000004",
    color: "#9b59b6",
    manage: false,
    channels: ["general"],
  },
};
export const ICONS = [
  { emoji: "🎲", color: "#5865f2" },
  { emoji: "🧠", color: "#e67e22" },
  { emoji: "👋", color: "#23a55a" },
  { emoji: "💡", color: "#c99a2e" },
  { emoji: "🤖", color: "#4f545c" },
  { emoji: "🐙", color: "#9b59b6" },
  // More choices for common kinds of bots: music, quotes, reminders,
  // moderation, polls.
  { emoji: "🎵", color: "#e0457b" },
  { emoji: "💬", color: "#2e86c1" },
  { emoji: "⏰", color: "#c0392b" },
  { emoji: "🛡️", color: "#16a085" },
  { emoji: "📊", color: "#7cb342" },
];
export const COMMANDS: Record<Behavior, CommandSpec[]> = {
  dice: [
    {
      name: "roll",
      description: "Roll some dice",
      options: [
        {
          name: "sides",
          description: "How many sides (default 20)",
          type: "integer",
        },
        {
          name: "count",
          description: "How many dice (default 1)",
          type: "integer",
        },
      ],
    },
    { name: "stats", description: "Your rolling stats" },
  ],
  trivia: [
    { name: "trivia", description: "Ask a trivia question" },
    { name: "score", description: "See your trivia points" },
  ],
  welcome: [
    {
      name: "welcome",
      description: "Welcome someone",
      options: [
        {
          name: "who",
          description: "Who to welcome",
          type: "user",
          required: true,
        },
      ],
    },
    { name: "rules", description: "Show the server rules" },
  ],
  facts: [{ name: "fact", description: "A random fun fact" }],
  hello: [
    { name: "hello", description: "Say hi" },
    { name: "ping", description: "Check the bot is awake" },
  ],
};
// Schedules in a bot's manifest.
export const SCHEDULES: Record<Behavior, string[]> = {
  dice: [],
  trivia: ["daily-question (every day at 6 pm)"],
  welcome: [],
  facts: ["morning-fact (every day at 9 am)"],
  hello: [],
};

let counter = 0;
export const uid = () =>
  Date.now().toString(36) +
  (counter++).toString(36) +
  Math.random().toString(36).slice(2, 6);
export const iso = () => new Date().toISOString();

function at(daysAgo: number, hour: number, minute: number) {
  const d = new Date();
  d.setDate(d.getDate() - daysAgo);
  d.setHours(hour, minute, 0, 0);
  return d.toISOString();
}

// A live bot's recent activity and logs, like the mock API's. `endAt`: when
// it stopped answering (a paused bot has no uses after that).
function seedActivity(
  bot: Bot,
  channel: string,
  count: number,
  endAt?: string,
) {
  const end = endAt ? new Date(endAt).getTime() : Date.now();
  const users = ["kit", "ozzie", "marlowe", USER.name];
  const commands = COMMANDS[bot.behavior].map((c) => c.name);
  const activity: Activity[] = [];
  const logs: LogLine[] = [];
  for (let i = 0; i < count; i++) {
    const when = new Date(
      end - (i * 23 + (i % 3) * 4 + 3) * 60000,
    ).toISOString();
    // mochi has two problems in its recent activity; quizzy has none.
    const failed = bot.id === "mochi" && (i === 4 || i === 11);
    const kind: Activity["kind"] =
      i % 5 === 2 ? "interaction" : i % 7 === 3 ? "message" : "command";
    const name =
      kind === "command"
        ? commands[i % commands.length]
        : kind === "interaction"
          ? bot.behavior === "dice"
            ? "Roll again"
            : "an answer button"
          : undefined;
    const user = users[i % users.length];
    activity.push({
      id: `${bot.id}-ev-${i}`,
      at: when,
      kind,
      name,
      user,
      channel,
      ok: !failed,
      ms: 18 + ((i * 37) % 140),
      error: failed
        ? "TypeError: Cannot read properties of undefined (reading 'length')"
        : undefined,
    });
    logs.push({
      id: `${bot.id}-log-${i}`,
      at: when,
      level: failed ? "error" : "info",
      message: failed
        ? `${commandText(bot, name ?? "roll")} failed: TypeError: Cannot read properties of undefined (reading 'length')`
        : kind === "command"
          ? `${commandText(bot, name ?? "roll")} by ${user}`
          : kind === "interaction"
            ? `${user} clicked ${name}`
            : `message from ${user}`,
    });
  }
  return { activity, logs };
}

export function seed(settings: Settings): State {
  const base: State = {
    bots: [],
    discordBots: [],
    installed: { [SHARED]: [] },
    gone: [],
    signedOut: false,
    tokenFocus: null,
    chat: [],
    playground: {},
    memory: {},
    activity: {},
    logs: {},
    view: { kind: "home" },
    focus: null,
    pinned: null,
    phoneTry: false,
    composerCaret: null,
    glowTick: 0,
    builderTyping: false,
    botTyping: null,
    drafts: {},
    focusTick: 0,
    panel: true,
    modal: null,
    toast: null,
    settings,
  };
  if (settings.scenario === "new")
    return { ...base, view: { kind: "new", draft: newDraft() } };
  const d3 = (h: number, m: number) => at(3, h, m),
    d2 = (h: number, m: number) => at(2, h, m),
    d1 = (h: number, m: number) => at(1, h, m),
    d0 = (h: number, m: number) => at(0, h, m);
  const text = (
    from: "you" | "builder",
    when: string,
    body: string,
  ): ChatItem => ({ id: uid(), at: when, kind: "text", from, text: body });
  const event = (
    when: string,
    icon: EventIcon,
    body: string,
    actor?: "you",
  ): ChatItem => ({
    id: uid(),
    at: when,
    kind: "event",
    icon,
    text: body,
    actor,
  });
  const steps = (when: string, list: string[], summary: string): ChatItem => ({
    id: uid(),
    at: when,
    kind: "steps",
    steps: list,
    active: false,
    summary,
  });
  const card = (
    when: string,
    c: Card,
    state: CardState = "done",
  ): ChatItem => ({ id: uid(), at: when, kind: "card", state, card: c });
  const built = (command: string) => [
    "Read its code",
    "Wrote its code",
    "Set up its commands",
    "Ran 3 checks",
    `Tried ${command}`,
  ];
  const changed = (command: string) => [
    "Read its code",
    "Changed its code",
    "Ran 3 checks",
    `Tried ${command}`,
  ];
  const mochi: Bot = {
    id: "mochi",
    name: "mochi",
    ...ICONS[0],
    description:
      "Rolls dice for our D&D group, with a button to roll again and stats for who's luckiest.",
    behavior: "dice",
    // Its draft (unpublished) cheers when it rolls.
    voice: "excited",
    status: "live",
    released: 2,
    changes: true,
    versions: [
      { n: 1, at: d3(14, 10), commands: ["roll"] },
      { n: 2, at: d1(10, 22), commands: ["roll", "stats"] },
    ],
    channels: [{ guild: "Dice Goblins", channel: "dice-tower" }],
    createdAt: d3(14, 3),
  };
  const quizzy: Bot = {
    id: "quizzy",
    name: "quizzy",
    ...ICONS[1],
    description: "Posts a trivia question when asked and keeps score.",
    behavior: "trivia",
    voice: "plain",
    status: "paused",
    released: 1,
    changes: false,
    versions: [{ n: 1, at: d2(19, 44), commands: ["trivia", "score"] }],
    channels: [{ guild: "Cozy Corner", channel: "bot-playground" }],
    createdAt: d2(19, 38),
  };
  const penny: Bot = {
    id: "penny",
    name: "penny",
    ...ICONS[2],
    description: "Welcomes new members and shows the rules.",
    behavior: "welcome",
    voice: "plain",
    status: "draft",
    changes: true,
    versions: [],
    channels: [],
    createdAt: d1(15, 31),
  };
  const mochiData = seedActivity(mochi, "dice-tower", 14);
  // quizzy was paused yesterday at 9:06 pm: nothing after that.
  const quizzyData = seedActivity(quizzy, "bot-playground", 9, d1(21, 0));
  return {
    ...base,
    focus: "mochi",
    installed: { [SHARED]: ["Cozy Corner", "Dice Goblins"] },
    // Own Discord bots (bring your own app).
    discordBots: [
      {
        id: "pebble",
        name: "Pebble",
        ...ICONS[5],
        appId: "1391774020552315904",
        status: "ready",
        messageContent: true,
      },
      {
        id: "helper",
        name: "Helper Bot",
        ...ICONS[4],
        appId: "1377210984405938176",
        status: "needs_token",
        messageContent: true,
      },
    ],
    bots: [mochi, quizzy, penny],
    activity: { mochi: mochiData.activity, quizzy: quizzyData.activity },
    logs: { mochi: mochiData.logs, quizzy: quizzyData.logs },
    chat: [
      text(
        "you",
        d3(14, 2),
        "roll dice for our D&D group, with a button to roll again",
      ),
      text(
        "builder",
        d3(14, 3),
        "Love it. I'll call it **mochi**. Pick a picture while I build:",
      ),
      card(d3(14, 3), { type: "icon", botId: "mochi", choice: 0 }),
      event(d3(14, 3), "create", "created <@mochi>"),
      steps(d3(14, 4), built("/mochi roll"), "Built mochi · checks passed"),
      text(
        "builder",
        d3(14, 4),
        "<@mochi> is ready to try in <#mochi>. When you like how it replies, add it to Discord:",
      ),
      card(d3(14, 4), {
        type: "connect",
        botId: "mochi",
        intro: true,
        result: "#dice-tower",
      }),
      event(d3(14, 10), "publish", "put <@mochi> live in #dice-tower", "you"),

      text(
        "you",
        d2(19, 37),
        "make a bot that posts trivia questions and keeps score",
      ),
      text(
        "builder",
        d2(19, 38),
        "Great idea. Meet **quizzy**. Pick a picture while I build:",
      ),
      card(d2(19, 38), { type: "icon", botId: "quizzy", choice: 1 }),
      event(d2(19, 38), "create", "created <@quizzy>"),
      steps(
        d2(19, 40),
        built("/quizzy trivia"),
        "Built quizzy · checks passed",
      ),
      card(d2(19, 40), {
        type: "connect",
        botId: "quizzy",
        intro: true,
        result: "#bot-playground",
      }),
      event(
        d2(19, 44),
        "publish",
        "put <@quizzy> live in #bot-playground",
        "you",
      ),

      text("you", d1(10, 20), "<@mochi> add a stats command"),
      text("builder", d1(10, 20), "On it. Updating <@mochi>."),
      steps(
        d1(10, 21),
        changed("/mochi stats"),
        "Updated mochi · checks passed",
      ),
      text(
        "builder",
        d1(10, 21),
        "Done! <@mochi> now has **/mochi stats**. Try it in <#mochi>. Want to publish it?",
      ),
      card(d1(10, 21), { type: "publish", botId: "mochi", version: 2 }),
      event(
        d1(10, 22),
        "publish",
        "published <@mochi> v2 · live in #dice-tower",
        "you",
      ),

      text(
        "you",
        d1(15, 30),
        "make a bot that welcomes new members and shows the rules",
      ),
      text(
        "builder",
        d1(15, 31),
        "Meet **penny**. Pick a picture while I build:",
      ),
      card(d1(15, 31), { type: "icon", botId: "penny", choice: 2 }),
      event(d1(15, 31), "create", "created <@penny>"),
      steps(d1(15, 33), built("/penny welcome"), "Built penny · checks passed"),
      text(
        "builder",
        d1(15, 33),
        "<@penny> is ready to try in <#penny>. Discord doesn't tell bots when someone joins, so penny welcomes people with **/penny welcome**. When you like it, add it to Discord:",
      ),
      card(
        d1(15, 33),
        { type: "connect", botId: "penny", intro: true },
        "open",
      ),

      text(
        "you",
        d1(21, 5),
        "<@quizzy> pause it for now, we're redoing our channels",
      ),
      text(
        "builder",
        d1(21, 5),
        "Sure. Paused bots ignore messages and commands until you resume them. Nothing is lost.",
      ),
      card(d1(21, 5), { type: "pause", botId: "quizzy", mode: "pause" }),
      event(d1(21, 6), "pause", "paused <@quizzy>", "you"),

      text("you", d0(9, 11), "<@mochi> make the replies a bit more excited 🎉"),
      text("builder", d0(9, 11), "On it. Updating <@mochi>."),
      steps(d0(9, 12), changed("/mochi roll"), "Updated mochi · checks passed"),
      text(
        "builder",
        d0(9, 12),
        "Done! <@mochi> now cheers when it rolls. Try it in <#mochi>. Want to publish it?",
      ),
      card(d0(9, 12), { type: "publish", botId: "mochi" }, "open"),
    ],
    playground: {
      mochi: [
        {
          id: uid(),
          at: d0(9, 13),
          from: "you",
          text: "roll 2d6",
        },
        {
          id: uid(),
          at: d0(9, 13),
          from: "bot",
          trigger: "roll 2d6",
          reply: {
            content: `🎲 **${USER.name}** rolled 4 + 5 = **9** 🎉`,
            rows: [
              [
                {
                  type: "button",
                  id: "roll:6:2",
                  label: "Roll again",
                  style: "primary",
                  emoji: "🎲",
                },
              ],
            ],
          },
        },
      ],
    },
    memory: { mochi: { rolls: 2, best: 5 }, quizzy: { points: 1, next: 1 } },
  };
}

// What a typed name becomes, as the server takes it: lowercase, dashes.
export const slugName = (name: string) =>
  name
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "-")
    .replace(/[^a-z0-9_-]/g, "")
    .slice(0, 32);
// A command as people type it: `/mochi roll` on Camel's app, `/roll` on the
// bot's own app.
// Always lowercase, whatever the bot's name looks like.
export const commandText = (bot: Pick<Bot, "name" | "app">, name: string) =>
  (bot.app ? `/${name}` : `/${slugName(bot.name)} ${name}`).toLowerCase();
export const testChannel = (bot: Pick<Bot, "name">) =>
  `try-${slugName(bot.name)}`;
export const inDiscord = (bot: Bot) =>
  bot.released !== undefined && bot.channels.length > 0;
export const servers = (bot: Bot) => [
  ...new Set(bot.channels.map((b) => b.guild)),
];
export const channelLink = (b: Binding) =>
  `https://discord.com/channels/${SERVERS[b.guild]?.id ?? "0"}/0`;

// Own Discord bots.
export const ownBot = (s: Pick<State, "discordBots">, bot: Bot) =>
  bot.app && bot.app !== SHARED
    ? s.discordBots.find((d) => d.id === bot.app)
    : undefined;
export const usedBy = (s: Pick<State, "bots">, d: DiscordBot) =>
  s.bots.find((b) => b.app === d.id);
export const freeDiscordBots = (s: Pick<State, "discordBots" | "bots">) =>
  s.discordBots.filter((d) => d.status === "ready" && !usedBy(s, d));
// Servers of the bot's channels its app isn't in yet (after moving to
// another app; it can't answer there until the app is added).
export const missingServers = (
  s: Pick<State, "discordBots" | "installed">,
  bot: Bot,
) => {
  const have = s.installed[bot.app ?? SHARED] ?? [];
  return [...new Set(bot.channels.map((c) => c.guild))].filter(
    (g) => !have.includes(g),
  );
};
export const needsToken = (s: Pick<State, "discordBots">, bot: Bot) => {
  const own = ownBot(s, bot);
  return own && own.status !== "ready" ? own : undefined;
};
export const editInDiscord = (appId: string) =>
  `https://discord.com/developers/applications/${appId}/bot`;

// The other bots that answer in a channel (all share the camel app).
const othersIn = (bots: Bot[], bot: Bot, b: Binding) =>
  bots.filter(
    (o) =>
      o.id !== bot.id &&
      o.status !== "paused" &&
      o.channels.some((c) => c.guild === b.guild && c.channel === b.channel),
  );
// How people talk to a bot in Discord (docs: name or prefix at the start, a
// reply to its message, `/<bot> <command>`, or a bare @camel when it's the
// only bot in the channel).
export function talkLines(s: Pick<State, "bots" | "discordBots">, bot: Bot) {
  const own = ownBot(s, bot);
  const first = COMMANDS[bot.behavior][0]?.name ?? "help";
  const lines: { text: string; note: string }[] = [];
  if (own) {
    lines.push({ text: `@${own.name} …`, note: "anywhere it's added" });
    lines.push({ text: commandText(bot, first), note: "its commands" });
    return lines;
  }
  lines.push({ text: commandText(bot, first), note: "its commands" });
  lines.push({
    text: `${bot.name}, ${first}`,
    note: "say its name first, anywhere in the server",
  });
  const alone = bot.channels.find((b) => !othersIn(s.bots, bot, b).length);
  if (alone)
    lines.push({
      text: `@${SHARED_NAME} ${first}`,
      note: `in #${alone.channel}, where it's the only bot`,
    });
  return lines;
}
// The one line used in chat replies.
export const talkText = (bot: Bot) =>
  commandText(bot, COMMANDS[bot.behavior][0]?.name ?? "help");

export function statusText(
  bot: Bot,
  s: Pick<State, "discordBots" | "installed">,
) {
  if (needsToken(s, bot)) return "Needs a new token";
  if (bot.status !== "paused" && missingServers(s, bot).length)
    return `Needs adding to ${missingServers(s, bot)[0]}`;
  if (bot.status === "paused") return "Paused";
  if (bot.status === "draft") return "Draft";
  const [first, ...rest] = bot.channels;
  if (!first) return "Live";
  return `Live in #${first.channel}${rest.length ? ` +${rest.length}` : ""}`;
}
// Whether the draft has changes that aren't in Discord yet.
export const publishText = (bot: Bot) =>
  bot.released === undefined
    ? "Not published yet"
    : bot.changes
      ? "Unpublished changes"
      : "Up to date";
// A dot only when it tells you something: live, or yellow when it needs a look.
export const dotFor = (
  bot: Bot,
  s: Pick<State, "discordBots" | "installed">,
) =>
  needsToken(s, bot) ||
  (bot.status !== "paused" && missingServers(s, bot).length)
    ? "attention"
    : bot.status === "live"
      ? "live"
      : null;
export const newDraft = (patch: Partial<Draft> = {}): Draft => ({
  step: "describe",
  words: "",
  app: "camel",
  camel: {},
  own: {},
  ...patch,
});
export const whereText = (bot: Bot) => {
  const names = bot.channels.map((b) => "#" + b.channel);
  if (names.length <= 1) return names[0] ?? "Discord";
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  return `${names.length} channels`;
};
