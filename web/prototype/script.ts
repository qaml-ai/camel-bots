// Scripted stand-in for camel-builder and for the bots in their test
// channels. In the real product the builder is a camelRun agent per bot and
// the test channel runs the draft with POST /api/bots/{id}/preview; see
// docs/discord-ui.md.
import {
  type Behavior,
  type Bot,
  type Card,
  type CardState,
  type ChatItem,
  type Component,
  type DiscordBot,
  type Draft,
  type EventIcon,
  type Found,
  type Look,
  type Memory,
  type PgMessage,
  type Reply,
  type State,
  type TokenPurpose,
  type Voice,
  COMMANDS,
  DISCORD_WAIT,
  ICONS,
  MAX_DISCORD_BOTS,
  commandText,
  RESERVED,
  SHARED,
  SHARED_NAME,
  USER,
  inDiscord,
  iso,
  missingServers,
  needsToken,
  ownBot,
  slugName,
  talkText,
  uid,
  usedBy,
  whereText,
} from "./data.ts";

export type Step = { wait: number; apply: (s: State) => State };
type CardItem = Extract<ChatItem, { kind: "card" }>;

const step = (wait: number, apply: (s: State) => State): Step => ({
  wait,
  apply,
});
const say = (text: string): ChatItem => ({
  id: uid(),
  at: iso(),
  kind: "text",
  from: "builder",
  text,
});
const ev = (icon: EventIcon, text: string, actor?: "you"): ChatItem => ({
  id: uid(),
  at: iso(),
  kind: "event",
  icon,
  text,
  actor,
});
const card = (c: Card, state: CardState = "open"): ChatItem => ({
  id: uid(),
  at: iso(),
  kind: "card",
  state,
  card: c,
});
const push = (s: State, ...items: ChatItem[]): State => ({
  ...s,
  chat: [...s.chat, ...items],
});
const toast = (s: State, text: string): State => ({
  ...s,
  toast: { id: uid(), text },
});
const think = (wait = 400) =>
  step(wait, (s) => ({ ...s, builderTyping: true }));
const reply = (...items: ChatItem[]) => [
  think(),
  step(900, (s) => push({ ...s, builderTyping: false }, ...items)),
];
export const logEvent = (
  st: State,
  icon: EventIcon,
  text: string,
  actor?: "you",
) => push(st, ev(icon, text, actor));

export const findBot = (s: State, id: string) =>
  s.bots.find((b) => b.id === id);
export function patchBot(
  s: State,
  id: string,
  patch: Partial<Bot> | ((b: Bot) => Partial<Bot>),
): State {
  return {
    ...s,
    bots: s.bots.map((b) =>
      b.id === id
        ? { ...b, ...(typeof patch === "function" ? patch(b) : patch) }
        : b,
    ),
  };
}
export function patchCard(
  s: State,
  id: string,
  patch: (item: CardItem) => Partial<CardItem>,
): State {
  return {
    ...s,
    chat: s.chat.map((i) =>
      i.id === id && i.kind === "card" ? { ...i, ...patch(i) } : i,
    ),
  };
}
const patchCardData = (
  s: State,
  id: string,
  data: Record<string, unknown>,
  state?: CardState,
) =>
  patchCard(s, id, (i) => ({
    card: { ...i.card, ...data } as Card,
    ...(state ? { state } : {}),
  }));

export const mentions = (text: string) =>
  [...text.matchAll(/<@([\w-]+)>/g)].map((m) => m[1]);
const escapeRe = (x: string) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export function mentionPattern(bots: Bot[]) {
  if (!bots.length) return null;
  const names = [...bots]
    .sort((a, b) => b.name.length - a.name.length)
    .map((b) => escapeRe(b.name));
  return new RegExp("@(" + names.join("|") + ")(?![\\w-])", "gi");
}
// Like Discord, mentions are stored as ids.
export function tokenize(bots: Bot[], text: string) {
  const re = mentionPattern(bots);
  if (!re) return text;
  return text.replace(re, (_, name: string) => {
    const bot = bots.find((b) => b.name.toLowerCase() === name.toLowerCase());
    return bot ? `<@${bot.id}>` : "@" + name;
  });
}
// Later: something shaped like a Discord bot token.
export const looksLikeToken = (text: string) =>
  /[\w-]{20,30}\.[\w-]{5,8}\.[\w-]{25,45}/.test(text);

const HELP = [
  "Here's what I can do:",
  "• **Make a new bot**: just describe what it should do.",
  "• **Change a bot**: mention it, like “@mochi reply like a pirate”. You try the change in its test channel, then publish it when you're happy.",
  "• **Publish, pause or roll back a bot**: I always ask you to confirm first.",
  "• **Add a bot to Discord**: like “@mochi add it to another channel”.",
  "",
  "To delete a bot or download its data, use its dashboard.",
].join("\n");

export function builderTurn(s: State, text: string): Step[] {
  const ids = mentions(text).filter((id) => findBot(s, id));
  const words = text
    .replace(/<[@#][\w-]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const l = words.toLowerCase();
  if (/^(help|\?)$|what can you do/.test(l)) return reply(say(HELP));
  if (ids.length) return botRequest(s, ids[0], words);
  if (/\btoken\b/.test(l) || /\b(connect|add)\b.*\bdiscord bots?\b/.test(l))
    return askForToken(
      s,
      { purpose: "add" },
      {
        intro:
          "Paste your Discord bot's token in the private box. Once it's connected, you can give it to one of your bots:",
      },
    );
  const wantsNew =
    (/\b(new|create|build|make|want|need)\b/.test(l) && /\bbots?\b/.test(l)) ||
    /\bbot (that|which|who|to)\b/.test(l);
  if (wantsNew || !s.bots.length) return newBot(s, words);
  if (s.bots.length === 1) return botRequest(s, s.bots[0].id, words);
  return reply(
    say("Which bot should I change?"),
    card({ type: "which", request: words }),
  );
}

// Publishing is always the user's click. A bot that isn't in Discord yet is
// published when it's added to a channel.
function publishOffer(bot: Bot): ChatItem[] {
  if (!inDiscord(bot))
    return [
      say(
        `<@${bot.id}> isn't in Discord yet. Adding it to a channel publishes it:`,
      ),
      card({ type: "connect", botId: bot.id }),
    ];
  if (bot.changes)
    return [
      say(`Here's what will go live:`),
      card({ type: "publish", botId: bot.id }),
    ];
  return [say(`<@${bot.id}> is up to date: there's nothing new to publish.`)];
}

const PUBLISH =
  /\b(publish|go live|put (it )?live|deploy|launch|ship|release)\b/;
// "make it friendlier and put it live" is a change plus a publish.
function alsoChanges(l: string) {
  const rest = l
    .replace(new RegExp(PUBLISH.source, "g"), " ")
    .replace(
      /\b(and|then|it|its|now|please|again|too|also|the|change|changes|when|once|after|done|right|away|so|can|you|could)\b/g,
      " ",
    )
    .replace(/[^a-z0-9 ]/g, " ");
  return rest.split(/\s+/).filter((w) => w.length > 1).length >= 2;
}

function botRequest(s: State, id: string, words: string): Step[] {
  const bot = findBot(s, id)!;
  const l = words.toLowerCase();
  const own = ownBot(s, bot);
  const out = (...steps: Step[]) => [
    step(0, (st) => ({ ...st, focus: id })),
    ...steps,
  ];
  if (!l) return out(...reply(say(`What should I change about <@${id}>?`)));
  if (/\b(delete|get rid of|destroy)\b/.test(l))
    return out(
      ...reply(
        say(
          `Deleting <@${id}> erases its saved data for good, so you do that yourself on its dashboard. You can download a copy of its data first.`,
        ),
        card({ type: "delete", botId: id }),
      ),
    );
  const broken = needsToken(s, bot);
  // Its own app is set up on the "Connect your Discord app" step.
  const setup = () =>
    out(
      ...reply(
        say(
          `<@${id}> can have its own name and picture in Discord with an app of its own. It takes about 5 minutes:`,
        ),
        card({ type: "own", botId: id }),
      ),
    );
  const fixToken = (why: string) =>
    out(
      ...askForToken(
        s,
        { purpose: "replace", botId: id, discordBotId: broken!.id },
        {
          intro: `<@${id}>'s Discord app needs a new token ${why}. Paste one from the Discord Developer Portal (Bot → Reset Token):`,
        },
      ),
    );
  if (/\btoken\b/.test(l)) {
    if (!own)
      return out(
        ...reply(
          say(
            `<@${id}> uses the shared camel app, so there's no token to replace.`,
          ),
        ),
      );
    return out(
      ...askForToken(
        s,
        { purpose: "replace", botId: id, discordBotId: own.id },
        {
          intro: `Paste a new token for <@${id}>'s Discord bot. In the Discord Developer Portal, Bot → Reset Token gives you one:`,
        },
      ),
    );
  }
  if (
    /\b(own|my) (own )?discord (bot|app)\b|\bits own (discord )?(bot|app)\b/.test(
      l,
    )
  ) {
    if (!own) return setup();
    return out(
      ...reply(
        say(`<@${id}> already has its own Discord app, **${own.name}**.`),
      ),
    );
  }
  if (
    /\b(different|another|other|new) discord bot\b|\bswitch\b.*\b(discord|bots?|app)\b/.test(
      l,
    )
  )
    return out(
      ...reply(
        say(
          `Sure. <@${id}> keeps its channels; a new app needs adding to their servers:`,
        ),
        card({ type: "switch", botId: id }),
      ),
    );
  if (/\b(rename|call it|name it|change (its|the) name|new name)\b/.test(l)) {
    const asked = words
      .match(
        /(?:rename(?:\s+it)?(?:\s+to)?|call it|name it|name to|new name(?:\s+is)?)\s+["“]?(.+?)["”]?[.!]?$/i,
      )?.[1]
      ?.trim();
    if (!asked)
      return out(...reply(say(`What should <@${id}>'s new name be?`)));
    if (own) {
      if (broken) return fixToken("before I can rename it");
      return out(...discordChange(s, id, { name: asked }));
    }
    const name = slugName(asked);
    const problem = nameProblem(s, id, name);
    if (problem) return out(...reply(say(problem)));
    return out(
      ...reply(
        say(
          `Its slash command becomes **/${name}**, and people call it by the new name.`,
        ),
        card({ type: "rename", botId: id, name }),
      ),
    );
  }
  if (/\b(pause|stop|turn (it )?off|disable|shut)\b/.test(l)) {
    if (bot.status !== "live")
      return out(
        ...reply(
          say(
            bot.status === "paused"
              ? `<@${id}> is already paused.`
              : `<@${id}> isn't in Discord yet, so there's nothing to pause.`,
          ),
        ),
      );
    return out(
      ...reply(
        say(
          `Sure. Paused bots ignore messages and commands in ${whereText(bot)} until you resume them. Nothing is lost.`,
        ),
        card({ type: "pause", botId: id, mode: "pause" }),
      ),
    );
  }
  if (/\b(resume|unpause|start|turn (it )?on|wake)\b/.test(l)) {
    if (bot.status === "paused")
      return out(
        ...reply(
          say(`This brings <@${id}> back in ${whereText(bot)}:`),
          card({ type: "pause", botId: id, mode: "resume" }),
        ),
      );
    return out(...reply(...publishOffer(bot)));
  }
  if (/\b(roll ?back|undo|go back|previous|revert|older version)\b/.test(l)) {
    if (!bot.released || bot.released < 2)
      return out(
        ...reply(
          say(`<@${id}> doesn't have an earlier version to go back to.`),
        ),
      );
    return out(
      ...reply(
        say(`I can switch <@${id}> back to v${bot.released - 1}.`),
        card({ type: "rollback", botId: id, version: bot.released - 1 }),
      ),
    );
  }
  if (/\b(icon|avatar|picture|pic|emoji|logo)\b/.test(l)) {
    if (broken) return fixToken("before I can change its picture");
    return out(
      ...reply(
        say(
          own
            ? `Pick a new picture for <@${id}>. It changes in Discord too:`
            : `Pick a new icon for <@${id}>:`,
        ),
        card({ type: "icon", botId: id }),
      ),
    );
  }
  if (/\b(channels?|servers?|connect|invite|discord)\b/.test(l)) {
    if (broken) return fixToken("before it can join channels");
    return out(
      ...reply(
        say(
          bot.channels.length
            ? `Sure. Pick another channel for <@${id}>:`
            : `Let's add <@${id}> to Discord:`,
        ),
        card({ type: "connect", botId: id, more: bot.channels.length > 0 }),
      ),
    );
  }
  if (PUBLISH.test(l) && !alsoChanges(l)) {
    if (broken) return fixToken("before it can answer in Discord");
    return out(...reply(...publishOffer(bot)));
  }
  if (/\b(status|how is|is it (live|on|running|working))\b/.test(l)) {
    const where = bot.channels.length
      ? bot.channels.map((b) => `#${b.channel} (${b.guild})`).join(", ")
      : "not in Discord yet";
    const state =
      bot.status === "live"
        ? `live (v${bot.released})`
        : bot.status === "paused"
          ? "paused"
          : "a draft";
    return out(
      ...reply(
        say(
          `<@${id}> is ${state}. Where: ${where}.${bot.released && bot.changes ? " It has changes that aren't published yet." : ""}`,
        ),
      ),
    );
  }
  return out(...edit(s, bot, words));
}

function nameProblem(s: State, id: string, name: string) {
  if (!name) return "Names need letters or numbers.";
  if (RESERVED.includes(name))
    return `“${name}” is saved for the camel app itself. Pick another name.`;
  const bot = findBot(s, id);
  const clash = s.bots.find(
    (b) =>
      b.id !== id &&
      b.name === name &&
      (!bot ||
        b.channels.some((c) => bot.channels.some((d) => d.guild === c.guild))),
  );
  if (clash) return `You already have a bot called ${name}.`;
  return null;
}
export const renameProblem = nameProblem;

function newVoice(voice: Voice, words: string): Voice {
  if (/pirate/i.test(words)) return "pirate";
  if (/excit|hype|energ|cheer/i.test(words)) return "excited";
  if (/short|brief|concise/i.test(words)) return "short";
  if (/friend|kind|warm|nice/i.test(words)) return "friendly";
  if (/plain|normal|default/i.test(words)) return "plain";
  return voice;
}

// The builder's tool calls in plain words, shown live, then folded into one
// line ("Built mochi · checks passed"); the steps stay one click away.
function work(
  labels: string[],
  then: (st: State) => State,
  summary: string,
): Step[] {
  const id = uid();
  const steps: Step[] = [
    step(300, (st) =>
      push(st, {
        id,
        at: iso(),
        kind: "steps",
        steps: [labels[0]],
        active: true,
      }),
    ),
  ];
  labels.slice(1).forEach((_, i) =>
    steps.push(
      step(650, (st) => ({
        ...st,
        chat: st.chat.map((c) =>
          c.id === id && c.kind === "steps"
            ? { ...c, steps: labels.slice(0, i + 2) }
            : c,
        ),
      })),
    ),
  );
  steps.push(
    step(600, (st) =>
      then({
        ...st,
        chat: st.chat.map((c) =>
          c.id === id && c.kind === "steps"
            ? { ...c, active: false, summary }
            : c,
        ),
      }),
    ),
  );
  return steps;
}

// Editing changes the bot's draft only. Nothing reaches Discord until the
// user publishes, which saves a new version.
function edit(s: State, bot: Bot, words: string): Step[] {
  const first = COMMANDS[bot.behavior][0]?.name ?? "help";
  const own = ownBot(s, bot);
  // Reading ordinary messages needs Discord's Message Content setting.
  const content =
    own && !own.messageContent && needsMessages(words)
      ? [
          say(
            `To read ordinary messages, **${own.name}** needs Discord's Message Content setting on:`,
          ),
          card({ type: "content", botId: bot.id }),
        ]
      : [];
  return [
    think(),
    step(700, (st) =>
      push(
        { ...st, builderTyping: false },
        say(`On it. Updating <@${bot.id}>.`),
      ),
    ),
    ...work(
      [
        "Read its code",
        "Changed its code",
        "Ran 3 checks",
        `Tried ${commandText(bot, first)}`,
      ],
      (st) =>
        patchBot(st, bot.id, (b) => ({
          changes: true,
          voice: newVoice(b.voice, words),
        })),
      `Updated ${bot.name} · checks passed`,
    ),
    think(300),
    step(800, (st) => {
      const b = findBot(st, bot.id);
      const items =
        b && inDiscord(b)
          ? [
              say(`Done! Try it in <#${bot.id}>. Want to publish it?`),
              card({ type: "publish", botId: bot.id }),
            ]
          : [
              say(
                `Done! Try it in <#${bot.id}>. When you like how it replies, add it to Discord:`,
              ),
              card({ type: "connect", botId: bot.id }),
            ];
      return push({ ...st, builderTyping: false }, ...items, ...content);
    }),
  ];
}

const BEHAVIOR: Record<
  Behavior,
  { icon: number; names: string[]; description: string }
> = {
  dice: {
    icon: 0,
    names: ["mochi", "clatter", "nat"],
    description: "Rolls dice, with a button to roll again.",
  },
  trivia: {
    icon: 1,
    names: ["quizzy", "brainy", "pop"],
    description: "Asks trivia questions and keeps score.",
  },
  welcome: {
    icon: 2,
    names: ["penny", "hiya", "doorbell"],
    description: "Welcomes new members and shows the rules.",
  },
  facts: {
    icon: 3,
    names: ["nugget", "sparky", "fact-fox"],
    description: "Shares a fun fact when asked, and one every morning.",
  },
  hello: {
    icon: 4,
    names: ["pip", "biscuit", "sprout", "pebble"],
    description: "Says hi back.",
  },
};
// Whether a bot reads ordinary messages (not only commands and buttons):
// then its own app needs Discord's Message Content setting.
export function needsMessages(words: string, behavior?: Behavior) {
  return (
    behavior === "hello" ||
    /\b(messages?|says?|said|chat|talks?|keywords?|whenever someone|when someone|reads?|responds? to|replies to)\b/i.test(
      words,
    )
  );
}
function detectBehavior(words: string): Behavior {
  if (/dice|roll|d20|rpg|d&d|dnd/i.test(words)) return "dice";
  if (/trivia|quiz|question/i.test(words)) return "trivia";
  if (/welcome|greet|rules|new member|onboard/i.test(words)) return "welcome";
  if (/fact/i.test(words)) return "facts";
  return "hello";
}
function pickName(words: string, behavior: Behavior, s: State) {
  const taken = (n: string) =>
    RESERVED.includes(n) || s.bots.some((b) => b.name === n);
  const asked = words.match(
    /(?:called|named)\s+["“]?([A-Za-z0-9][\w '-]{0,30}?)["”]?(?=[.,!?]|$|\s+(?:that|who|which|and)\b)/i,
  )?.[1];
  const options = asked ? [slugName(asked)] : BEHAVIOR[behavior].names;
  const free = options.find((n) => n && !taken(n));
  if (free) return free;
  for (let i = 2; ; i++)
    if (!taken(`${options[0]}-${i}`)) return `${options[0]}-${i}`;
}

// What the create flow suggests from "What should your bot do?".
export function suggestBot(s: State, words: string) {
  const behavior = detectBehavior(words);
  return {
    behavior,
    name: pickName(words, behavior, s),
    look: freeLook(s, behavior),
  };
}
// Pictures your bots already use, so a new bot doesn't look like one of
// them in the rail. (Discord apps no bot uses don't count.)
export function takenLooks(s: State): Look[] {
  return s.bots.map((b) => ({
    emoji: b.emoji,
    color: b.color,
    picture: b.picture,
  }));
}
// The kind's own preset when it's free, else the first free one.
function freeLook(s: State, behavior: Behavior): Look {
  const taken = takenLooks(s);
  const used = (i: number) => taken.some((t) => t.emoji === ICONS[i].emoji);
  const own = BEHAVIOR[behavior].icon;
  const i = !used(own) ? own : ICONS.findIndex((_, k) => !used(k));
  return { ...ICONS[i < 0 ? own : i] };
}
// Names on Camel's app are also commands (`/mochi roll`) and how people
// address it (`mochi, roll`), like the backend checks them.
export function newNameProblem(name: string): string | null {
  if (!name) return "Give it a name.";
  if (name.length > 32) return "Use 32 characters or fewer.";
  if (!/^[a-z0-9_-]+$/.test(name))
    return "Use lowercase letters, numbers, - or _ (no spaces).";
  if (RESERVED.includes(name))
    return `“${name}” is saved for Camel itself. Pick another name.`;
  return null;
}
// Own apps: Discord's rule for a bot's name.
export function discordNameProblem(name: string): string | null {
  const n = name.trim();
  if (n.length < 2) return "Use at least 2 characters.";
  if (n.length > 32) return "Use 32 characters or fewer.";
  return null;
}
const sameLook = (a: Look, b: Look) =>
  a.emoji === b.emoji && a.color === b.color && a.picture === b.picture;

// A new bot, built right away. From the chat it's named for you, on Camel's
// app, with "Use my own app instead"; the create flow passes its choices.
export function planNewBot(
  s: State,
  words: string,
  opts: { name?: string; look?: Look; app?: string; flow?: boolean } = {},
): { bot: Bot; steps: Step[] } {
  const behavior = detectBehavior(words);
  const info = BEHAVIOR[behavior];
  const id = uid();
  const name = opts.name ?? pickName(words, behavior, s);
  const first = COMMANDS[behavior][0]?.name ?? "help";
  const bot: Bot = {
    id,
    name,
    ...(opts.look ?? freeLook(s, behavior)),
    description: info.description,
    behavior,
    voice: "plain",
    status: "draft",
    changes: true,
    versions: [],
    channels: [],
    createdAt: iso(),
    app: opts.app,
  };
  const add = (st: State): State => ({
    ...st,
    bots: [...st.bots, bot],
    focus: id,
    memory: { ...st.memory, [id]: {} },
  });
  const steps: Step[] = opts.flow
    ? [
        step(0, (st) => push(add(st), ev("create", `created <@${id}>`, "you"))),
        think(),
        step(900, (st) =>
          push(
            { ...st, builderTyping: false },
            say(`On it! I'm building <@${id}> now.`),
          ),
        ),
      ]
    : [
        think(),
        step(1000, (st) =>
          push(
            { ...add(st), builderTyping: false },
            say(
              `Love it. I'll call it **${name}**. Pick a picture while I build:`,
            ),
            card({ type: "icon", botId: id }),
            ev("create", `created <@${id}>`),
          ),
        ),
      ];
  steps.push(
    ...work(
      [
        "Read its code",
        "Wrote its code",
        "Set up its commands",
        "Ran 3 checks",
        `Tried ${commandText(bot, first)}`,
      ],
      (st) => st,
      `Built ${name} · checks passed`,
    ),
    think(300),
    step(900, (st) => {
      const b = findBot(st, id);
      if (!b) return { ...st, builderTyping: false };
      const own = ownBot(st, b);
      return push(
        { ...st, builderTyping: false },
        say(
          own
            ? `<@${id}> is ready to try in <#${id}>. When you like how it replies, add **${own.name}** to a server:`
            : `<@${id}> is ready to try in <#${id}>. When you like how it replies, add it to Discord:`,
        ),
        card({ type: "connect", botId: id, intro: true }),
      );
    }),
  );
  return { bot, steps };
}
function newBot(s: State, words: string): Step[] {
  return planNewBot(s, words).steps;
}

// "Create mochi": the create flow's choices. Own app: connect it (POST
// /api/apps), apply "Turn it on" and any name or picture change (PATCH
// /api/apps/{id}), then the bot runs on it.
export function createFromDraft(
  s: State,
  d: Draft,
): { bot: Bot; steps: Step[] } {
  const sug = suggestBot(s, d.words);
  const you = (st: State): State =>
    d.words.trim()
      ? {
          ...st,
          chat: [
            ...st.chat,
            {
              id: uid(),
              at: iso(),
              kind: "text",
              from: "you",
              text: d.words.trim(),
            },
          ],
        }
      : st;
  if (d.app === "own" && d.found) {
    const f = d.found;
    const name = (d.own.name ?? f.name).trim();
    const look = d.own.look ?? f.look;
    const appId = f.id ?? uid();
    const app: DiscordBot = {
      id: appId,
      name,
      emoji: look.emoji,
      color: look.color,
      picture: look.picture,
      appId: f.appId,
      status: "ready",
      messageContent: f.messageContent || !!f.turnOn,
    };
    const plan = planNewBot(s, d.words, {
      name,
      look,
      app: appId,
      flow: true,
    });
    const changed = [
      name !== f.name && "name",
      !sameLook(look, f.look) && "picture",
    ].filter(Boolean);
    const known = s.discordBots.some((x) => x.id === appId);
    const connect = step(0, (st) => ({
      ...you(st),
      discordBots: known
        ? st.discordBots.map((x) => (x.id === appId ? { ...x, ...app } : x))
        : [...st.discordBots, app],
    }));
    const events = step(0, (st) =>
      push(
        st,
        ...(known
          ? []
          : [ev("connect", `connected Discord app **${name}**`, "you")]),
        ...(changed.length
          ? [
              ev(
                "discord",
                `changed **${name}**'s ${changed.join(" and ")} in Discord`,
                "you",
              ),
            ]
          : []),
      ),
    );
    const [first, ...rest] = plan.steps;
    return { bot: plan.bot, steps: [connect, first, events, ...rest] };
  }
  const plan = planNewBot(s, d.words, {
    name: d.camel.name ?? sug.name,
    look: d.camel.look ?? sug.look,
    flow: true,
  });
  return { bot: plan.bot, steps: [step(0, you), ...plan.steps] };
}

// "Use my own app" for a bot that exists: it moves to its own app (PUT
// /api/bots/{id}/app) and keeps its channels; the app then needs adding to
// their servers.
export function connectOwnApp(s: State, botId: string, f: Found): Step[] {
  const bot = findBot(s, botId);
  if (!bot) return [];
  const appId = f.id ?? uid();
  const app: DiscordBot = {
    id: appId,
    name: f.name,
    emoji: f.look.emoji,
    color: f.look.color,
    picture: f.look.picture,
    appId: f.appId,
    status: "ready",
    messageContent: f.messageContent || !!f.turnOn,
  };
  const first = COMMANDS[bot.behavior][0]?.name ?? "help";
  return [
    step(0, (st) => {
      const known = st.discordBots.some((x) => x.id === appId);
      let next: State = {
        ...st,
        view: { kind: "home" },
        focus: botId,
        discordBots: known
          ? st.discordBots.map((x) => (x.id === appId ? { ...x, ...app } : x))
          : [...st.discordBots, app],
      };
      next = switchApp(next, botId, appId);
      next = {
        ...next,
        chat: next.chat.map((i) =>
          i.kind === "card" &&
          i.state === "open" &&
          (i.card.type === "own" || i.card.type === "switch") &&
          i.card.botId === botId
            ? { ...i, state: "done" }
            : i,
        ),
      };
      return push(
        next,
        ev("connect", `moved <@${botId}> to its own Discord app`, "you"),
      );
    }),
    think(),
    step(800, (st) => {
      const b = findBot(st, botId)!;
      const missing = missingServers(st, b);
      return push(
        { ...st, builderTyping: false },
        say(
          `Done: <@${botId}> now runs on its own Discord app, with its own name and picture and commands like \`/${first}\`.` +
            (missing.length
              ? ` Add ${f.name} to ${missing.join(" and ")} so it keeps answering in ${whereText(b)}:`
              : ""),
        ),
        ...(missing.length ? [card({ type: "servers", botId })] : []),
      );
    }),
  ];
}
// The bot's app joins a server (the real "Add to server" opens Discord).
export function addAppToServer(s: State, botId: string, guild: string): Step[] {
  const bot = findBot(s, botId);
  if (!bot) return [];
  const key = bot.app ?? SHARED;
  const name = ownBot(s, bot)?.name ?? SHARED_NAME;
  return [
    step(1200, (st) =>
      push(
        {
          ...st,
          installed: {
            ...st.installed,
            [key]: [...(st.installed[key] ?? []), guild],
          },
        },
        ev("connect", `added **${name}** to ${guild}`, "you"),
      ),
    ),
  ];
}

// "All bots": one change across every bot (variant 3's scope, or the
// "All bots" choice on the which-bot card).
function editAll(s: State, words: string): Step[] {
  const bots = s.bots;
  return [
    think(),
    step(700, (st) =>
      push(
        { ...st, builderTyping: false },
        say(`On it. Updating all ${bots.length} bots.`),
      ),
    ),
    ...work(
      [
        ...bots.map((b) => `Changed ${b.name}'s code`),
        "Ran checks for each",
        ...bots.map((b) => `Tried ${b.name}`),
      ],
      (st) =>
        bots.reduce(
          (acc, b) =>
            patchBot(acc, b.id, (x) => ({
              changes: true,
              voice: newVoice(x.voice, words),
            })),
          st,
        ),
      `Updated ${bots.length} bots · checks passed`,
    ),
    think(300),
    step(800, (st) => {
      const live = bots.filter((b) => {
        const cur = findBot(st, b.id);
        return cur && inDiscord(cur);
      });
      return push(
        { ...st, builderTyping: false },
        say(
          `Done! Try them on the right.${live.length ? " Publish each one when you're happy:" : ""}`,
        ),
        ...live.map((b) => card({ type: "publish", botId: b.id })),
      );
    }),
  ];
}

// Publishing saves the draft as a new version and points the bot at it.
function release(st: State, botId: string) {
  const b = findBot(st, botId)!;
  const n = b.versions.length + 1;
  return {
    st: patchBot(st, botId, (b2) => ({
      changes: false,
      released: n,
      status: b2.status === "paused" ? "paused" : "live",
      versions: [
        ...b2.versions,
        { n, at: iso(), commands: COMMANDS[b2.behavior].map((c) => c.name) },
      ],
    })),
    n,
  };
}
export function publishNow(st: State, botId: string, actor?: "you") {
  const r = release(st, botId);
  const bot = findBot(r.st, botId)!;
  return {
    st: logEvent(
      r.st,
      "publish",
      `published <@${botId}> v${r.n} · ${bot.status === "paused" ? "still paused" : "live in " + whereText(bot)}`,
      actor,
    ),
    n: r.n,
  };
}
export function rollbackTo(st: State, botId: string, version: number) {
  return logEvent(
    patchBot(st, botId, { released: version, changes: true }),
    "undo",
    `rolled <@${botId}> back to v${version}`,
    "you",
  );
}
export function setPaused(st: State, botId: string, paused: boolean) {
  return logEvent(
    patchBot(st, botId, (b) => ({
      status: paused ? "paused" : b.released ? "live" : "draft",
    })),
    "pause",
    `${paused ? "paused" : "resumed"} <@${botId}>`,
    "you",
  );
}
export function renameBot(st: State, botId: string, name: string) {
  const old = findBot(st, botId)?.name ?? "";
  return logEvent(
    patchBot(st, botId, { name }),
    "discord",
    `renamed ${old} to <@${botId}>`,
    "you",
  );
}

/* ---------- own Discord bots and the private token card ---------- */

export const fakeAppId = () =>
  "14" +
  Array.from({ length: 17 }, () => Math.floor(Math.random() * 10)).join("");
const FAKE_NAMES = ["Sparky", "Nimbus", "Pixel", "Comet"];

export function applyLook(
  st: State,
  botId: string,
  look: { name: string } | Look,
): State {
  const bot = findBot(st, botId);
  const own = bot && ownBot(st, bot);
  const next = patchBot(st, botId, look);
  // One name and picture: the bot's own app changes with it.
  return own
    ? {
        ...next,
        discordBots: next.discordBots.map((d) =>
          d.id === own.id ? { ...d, ...look } : d,
        ),
      }
    : next;
}
export const waitText = (what: "name" | "picture") =>
  `Discord limits how often a bot's ${what} can change. Try again in ${DISCORD_WAIT[what]}.`;
export function discordChange(
  s: State,
  botId: string,
  change: { name: string } | { look: Look },
  opts: { cardId?: string; fromPage?: boolean } = {},
): Step[] {
  const bot = findBot(s, botId);
  if (!bot || !ownBot(s, bot)) return [];
  const what = "name" in change ? "name" : "picture";
  if (s.settings.discord === "wait") {
    if (opts.fromPage) return [];
    return [
      step(0, (st) =>
        opts.cardId ? patchCardData(st, opts.cardId, { blocked: true }) : st,
      ),
      ...reply(
        say(`${waitText(what)} Or change it yourself in Discord:`),
        card({ type: "discord", botId }),
      ),
    ];
  }
  const look = "name" in change ? { name: change.name } : change.look;
  const event = ev(
    "discord",
    "name" in change
      ? `renamed ${bot.name} to <@${botId}> in Discord`
      : `changed <@${botId}>'s picture in Discord`,
    opts.fromPage ? "you" : undefined,
  );
  const first = step(0, (st) => {
    const marked = opts.cardId
      ? patchCardData(st, opts.cardId, { blocked: false })
      : st;
    return push(applyLook(marked, botId, look), event);
  });
  if (opts.fromPage || !("name" in change)) return [first];
  return [
    first,
    ...reply(
      say(
        `Done! In Discord, people now type \`@${change.name} …\` to talk to it.`,
      ),
    ),
  ];
}
// A bot runs on the camel app or one of your own Discord apps (PUT
// /api/bots/{id}/app). Its commands move with it and it keeps its channels
// (an own app has to be in their servers to answer there). On its own app it
// has one name and picture: the app's.
export function switchApp(st: State, botId: string, app: string): State {
  const own = st.discordBots.find((d) => d.id === app);
  return patchBot(
    st,
    botId,
    own
      ? {
          app,
          name: own.name,
          emoji: own.emoji,
          color: own.color,
          picture: own.picture,
        }
      : (b) => ({ app: undefined, name: slugName(b.name) || b.name }),
  );
}
// Disconnect an app that runs no bot (DELETE /api/apps/{id}): its commands
// and Camel's link to it are cleared. Its token can connect it again.
export function disconnectApp(st: State, id: string): State {
  const d = st.discordBots.find((x) => x.id === id);
  if (!d || usedBy(st, d)) return st;
  return logEvent(
    toast(
      { ...st, discordBots: st.discordBots.filter((x) => x.id !== id) },
      `Disconnected ${d.name}`,
    ),
    "pause",
    `disconnected Discord app **${d.name}** from Camel`,
    "you",
  );
}
export function markRevoked(
  st: State,
  id: string,
  status: "needs_token" | "disabled",
): State {
  return {
    ...st,
    discordBots: st.discordBots.map((d) =>
      d.id === id ? { ...d, status } : d,
    ),
  };
}
export type TokenTarget = {
  purpose: TokenPurpose;
  botId?: string;
  discordBotId?: string;
};
export function tokenAccepted(
  st: State,
  t: TokenTarget,
): { st: State; d: DiscordBot } {
  if (t.purpose === "replace" && t.discordBotId) {
    const d = {
      ...st.discordBots.find((x) => x.id === t.discordBotId)!,
      status: "ready" as const,
    };
    const next = {
      ...st,
      discordBots: st.discordBots.map((x) => (x.id === d.id ? d : x)),
    };
    return { st: next, d };
  }
  const bot = t.botId ? findBot(st, t.botId) : undefined;
  const taken = (n: string) =>
    [...st.bots, ...st.discordBots].some(
      (b) => b.name.toLowerCase() === n.toLowerCase(),
    );
  const d: DiscordBot = {
    id: uid(),
    // Read from Discord. Own apps usually have a capitalised name.
    name: bot
      ? bot.name.charAt(0).toUpperCase() + bot.name.slice(1)
      : (FAKE_NAMES.find((n) => !taken(n)) ?? "Sparky"),
    emoji: bot?.emoji ?? ICONS[3].emoji,
    color: bot?.color ?? ICONS[3].color,
    picture: bot?.picture,
    appId: fakeAppId(),
    status: "ready",
    messageContent: st.settings.token !== "content",
  };
  const next = { ...st, discordBots: [...st.discordBots, d] };
  return {
    st: bot && t.purpose !== "add" ? switchApp(next, bot.id, d.id) : next,
    d,
  };
}
export function askForToken(
  s: State,
  t: TokenTarget,
  opts: { intro?: string; hint?: boolean } = {},
): Step[] {
  const open = [...s.chat]
    .reverse()
    .find(
      (i): i is CardItem =>
        i.kind === "card" &&
        i.state === "open" &&
        i.card.type === "token" &&
        (opts.hint ||
          (i.card.purpose === t.purpose &&
            i.card.botId === t.botId &&
            i.card.discordBotId === t.discordBotId)),
    );
  const focus = (st: State, id: string): State => ({
    ...st,
    view: { kind: "home" },
    tokenFocus: { id, tick: Date.now() },
  });
  if (open && opts.hint)
    return [
      step(0, (st) =>
        focus(
          patchCardData(st, open.id, { hint: true, error: false }),
          open.id,
        ),
      ),
    ];
  if (open)
    return [
      think(),
      step(700, (st) =>
        focus(
          push(
            { ...st, builderTyping: false },
            say("Paste it in the private box above."),
          ),
          open.id,
        ),
      ),
    ];
  if (t.purpose !== "replace" && s.discordBots.length >= MAX_DISCORD_BOTS)
    return reply(
      say(
        `You've connected ${MAX_DISCORD_BOTS} Discord apps, the most one account can have. To free one up, open a bot's Settings, click **Change** next to its Discord app, and disconnect one you don't use.`,
      ),
    );
  const item = card({ type: "token", ...t, hint: opts.hint });
  const name = s.discordBots.find((d) => d.id === t.discordBotId)?.name;
  const intro = opts.hint
    ? undefined
    : (opts.intro ??
      {
        new: `Paste <@${t.botId}>'s Discord bot token in the private box:`,
        switch: `Paste the token of <@${t.botId}>'s new Discord bot in the private box:`,
        replace: `Paste a new token for **${name}** in the private box:`,
        add: "Paste your Discord bot's token in the private box:",
      }[t.purpose]);
  const post = (st: State) =>
    focus(
      push(
        { ...st, builderTyping: false },
        ...(intro ? [say(intro)] : []),
        item,
      ),
      item.id,
    );
  return opts.hint ? [step(0, post)] : [think(), step(900, post)];
}
function tokenFollowUp(st: State, t: TokenTarget, d: DiscordBot): ChatItem[] {
  if ((t.purpose === "new" || t.purpose === "switch") && t.botId)
    return [
      say(
        `Connected as **${d.name}**. Now pick where <@${t.botId}> should answer:`,
      ),
      card({ type: "connect", botId: t.botId }),
    ];
  const user = usedBy(st, d);
  if (t.purpose === "replace" && user)
    return [
      say(
        user.status === "paused"
          ? `That token works. <@${user.id}> stays paused until you resume it.`
          : `That token works. <@${user.id}> is answering again in ${whereText(user)}.`,
      ),
    ];
  if (t.purpose === "replace")
    return [say(`That token works. **${d.name}** is ready to use again.`)];
  return [
    say(
      `Connected **${d.name}**. Pick it when you make a new bot, or give it to a bot from its Settings: **Change**, next to its Discord app.`,
    ),
  ];
}
function tokenEvent(t: TokenTarget, d: DiscordBot) {
  if (t.purpose === "replace")
    return `gave Discord app **${d.name}** a new token`;
  if (t.purpose === "switch" && t.botId)
    return `switched <@${t.botId}> to its new Discord app **${d.name}**`;
  if (t.botId) return `connected Discord app **${d.name}** for <@${t.botId}>`;
  return `connected Discord app **${d.name}**`;
}

/* ---------- buttons on builder cards ---------- */

export function cardAction(
  s: State,
  itemId: string,
  action: string,
  arg?: string,
): Step[] {
  const item = s.chat.find(
    (i): i is CardItem => i.id === itemId && i.kind === "card",
  );
  if (!item) return [];
  const c = item.card;
  const botId = ("botId" in c ? c.botId : undefined) ?? "";
  const bot = findBot(s, botId);
  if (c.type === "token" && action === "submit") {
    const ok = s.settings.token !== "rejects";
    const accept = (st: State) => {
      if (!ok) return patchCardData(st, itemId, { busy: false, error: true });
      const r = tokenAccepted(st, c);
      return push(
        patchCardData(r.st, itemId, { busy: false, result: r.d.id }, "done"),
        // You pasted it: camel-builder never handles the token.
        ev("connect", tokenEvent(c, r.d), "you"),
      );
    };
    return [
      step(0, (st) =>
        patchCardData(st, itemId, { busy: true, error: false, hint: false }),
      ),
      step(1300, accept),
      ...(ok
        ? [
            think(),
            step(900, (st) => {
              const done = st.chat.find((i) => i.id === itemId);
              const resultId =
                done?.kind === "card" && done.card.type === "token"
                  ? done.card.result
                  : undefined;
              const d = st.discordBots.find((x) => x.id === resultId);
              return d
                ? push(
                    { ...st, builderTyping: false },
                    ...tokenFollowUp(st, c, d),
                  )
                : { ...st, builderTyping: false };
            }),
          ]
        : []),
    ];
  }
  if (c.type === "icon" && action === "look" && arg && bot) {
    const look = JSON.parse(arg) as Look;
    if (ownBot(s, bot))
      return discordChange(s, botId, { look }, { cardId: itemId });
    return [step(0, (st) => patchBot(st, botId, look))];
  }
  if (c.type === "which" && arg === "all")
    return [
      step(0, (st) => patchCardData(st, itemId, { choice: "all" }, "done")),
      ...editAll(s, c.request),
    ];
  if (c.type === "which" && arg) {
    return [
      step(0, (st) => patchCardData(st, itemId, { choice: arg }, "done")),
      ...botRequest(s, arg, c.request),
    ];
  }
  if (c.type === "content" && action === "turn-on" && bot) {
    const own = ownBot(s, bot);
    if (!own) return [];
    return [
      step(0, (st) =>
        push(
          patchCard(
            {
              ...st,
              discordBots: st.discordBots.map((d) =>
                d.id === own.id ? { ...d, messageContent: true } : d,
              ),
            },
            itemId,
            () => ({ state: "done" }),
          ),
          ev("discord", `turned on Message Content for **${own.name}**`, "you"),
        ),
      ),
    ];
  }
  if (c.type === "servers" && action === "add" && arg)
    return addAppToServer(s, c.botId, arg);
  if (action === "cancel")
    return [
      step(0, (st) => patchCard(st, itemId, () => ({ state: "cancelled" }))),
      ...reply(say("Okay, I left it as it is.")),
    ];
  if (!bot) return [];
  if (c.type === "publish" && action === "publish")
    return [
      step(0, (st) => patchCardData(st, itemId, { busy: true })),
      step(1200, (st) => {
        const r = publishNow(st, botId, "you");
        return patchCardData(
          r.st,
          itemId,
          { busy: false, version: r.n },
          "done",
        );
      }),
      think(),
      step(900, (st) => {
        const b = findBot(st, botId)!;
        return push(
          { ...st, builderTyping: false },
          say(
            b.status === "paused"
              ? `Published v${b.released}. <@${botId}> is still paused; resume it when you're ready.`
              : `<@${botId}> v${b.released} is live in ${whereText(b)}. Try it there with \`${talkText(b)}\`.`,
          ),
        );
      }),
    ];
  if (c.type === "pause" && action === "confirm")
    return [
      step(600, (st) =>
        setPaused(
          patchCard(st, itemId, () => ({ state: "done" })),
          botId,
          c.mode === "pause",
        ),
      ),
    ];
  if (c.type === "rollback" && action === "rollback")
    return [
      step(800, (st) =>
        rollbackTo(
          patchCard(st, itemId, () => ({ state: "done" })),
          botId,
          c.version,
        ),
      ),
    ];
  if (c.type === "rename" && action === "rename") {
    const problem = nameProblem(s, botId, c.name);
    if (problem) return reply(say(problem));
    return [
      step(0, (st) =>
        renameBot(
          patchCardData(st, itemId, { from: bot.name }, "done"),
          botId,
          c.name,
        ),
      ),
      ...reply(say(`Done. Its command is now **/${c.name}**.`)),
    ];
  }
  return [];
}

// The add-to-Discord dialog finished: the bot is in this channel now. The
// first time, that also publishes it (like the real dialog, which releases
// the draft and binds it in one go).
export function connected(
  s: State,
  o: {
    botId: string;
    cardId?: string;
    app: string;
    guild: string;
    channel: string;
  },
): Step[] {
  const bot = findBot(s, o.botId);
  if (!bot) return [];
  const fromChat = !!o.cardId;
  const apply = (st0: State) => {
    let st = patchBot(st0, o.botId, (b) => ({
      app: b.app ?? (o.app === SHARED ? undefined : o.app),
      channels: [...b.channels, { guild: o.guild, channel: o.channel }],
    }));
    const own = st.discordBots.find((d) => d.id === o.app);
    if (!bot.app && own)
      st = patchBot(st, o.botId, {
        name: own.name,
        emoji: own.emoji,
        color: own.color,
      });
    if (o.cardId)
      st = patchCardData(st, o.cardId, { result: `#${o.channel}` }, "done");
    // Adding it the first time also publishes it: one line for both.
    const needsRelease =
      bot.released === undefined || (!bot.channels.length && bot.changes);
    if (needsRelease) st = release(st, o.botId).st;
    const live = needsRelease && findBot(st, o.botId)?.status !== "paused";
    return logEvent(
      st,
      live ? "publish" : "connect",
      live
        ? `put <@${o.botId}> live in #${o.channel}`
        : `added <@${o.botId}> to #${o.channel} (${o.guild})`,
      "you",
    );
  };
  if (!fromChat) return [step(0, apply)];
  return [
    step(0, apply),
    think(),
    step(900, (st) => {
      const b = findBot(st, o.botId);
      if (!b) return st;
      return push(
        { ...st, builderTyping: false },
        say(
          b.status === "paused"
            ? `Added to #${o.channel}. <@${b.id}> answers there once you resume it.`
            : `<@${b.id}> is live in #${o.channel}! People there can just talk to it, or type \`${talkText(b)}\`.`,
        ),
      );
    }),
  ];
}

export function removeChannel(
  s: State,
  botId: string,
  guild: string,
  channel: string,
): Step[] {
  const bot = findBot(s, botId);
  if (!bot) return [];
  return [
    step(0, (st) =>
      logEvent(
        toast(
          patchBot(st, botId, (b) => ({
            channels: b.channels.filter(
              (c) => !(c.guild === guild && c.channel === channel),
            ),
          })),
          `${bot.name} left #${channel}`,
        ),
        "connect",
        `removed <@${botId}> from #${channel}`,
        "you",
      ),
    ),
  ];
}

// Delete erases the bot's data for good (BotStore.destroy).
export function deleteBot(s: State, botId: string): Step[] {
  const bot = findBot(s, botId);
  if (!bot) return [];
  return [
    step(0, (st) =>
      logEvent(
        {
          ...st,
          bots: st.bots.filter((b) => b.id !== botId),
          gone: [
            ...st.gone,
            { id: bot.id, name: bot.name, emoji: bot.emoji, color: bot.color },
          ],
          view:
            st.view.kind === "bot" && st.view.botId === botId
              ? { kind: "home" }
              : st.view,
          focus: st.focus === botId ? null : st.focus,
          modal: null,
          toast: { id: uid(), text: `${bot.name} is deleted` },
        },
        "delete",
        `deleted <@${botId}> and its data`,
        "you",
      ),
    ),
  ];
}

/* ---------- the bots in their test channels ---------- */

export type TestInput =
  | { kind: "message"; text: string }
  | {
      kind: "command";
      name: string;
      options: Record<string, string | number>;
    }
  | { kind: "interaction"; id: string; label: string; value?: string };

const TRIVIA: Record<
  string,
  { q: string; answers: string[]; correct: number }[]
> = {
  general: [
    {
      q: "Which planet has the most moons?",
      answers: ["Jupiter", "Saturn", "Neptune"],
      correct: 1,
    },
    {
      q: "What's the only food that never spoils?",
      answers: ["Rice", "Honey", "Salt"],
      correct: 1,
    },
  ],
  animals: [
    {
      q: "How many hearts does an octopus have?",
      answers: ["One", "Two", "Three"],
      correct: 2,
    },
    {
      q: "Which animal is called the ship of the desert?",
      answers: ["Camel", "Horse", "Llama"],
      correct: 0,
    },
  ],
};
const FACTS = [
  "Camels store fat, not water, in their humps.",
  "Octopuses have three hearts.",
  "Honey never spoils.",
  "A group of flamingos is called a flamboyance.",
];
const RULES = {
  title: "House rules",
  description:
    "1. Be kind\n2. No spam\n3. Keep it in the right channel\n4. Have fun",
  color: "#23a55a",
};

function voiced(voice: Voice, text: string) {
  switch (voice) {
    case "pirate":
      return `Arr! ${text} 🏴‍☠️`;
    case "excited":
      return `${text} 🎉`;
    case "friendly":
      return `${text} 😊`;
    case "short":
      return text.replace(/ — .*$/, "");
    default:
      return text;
  }
}
type Outcome = { reply?: Reply; react?: string; mem: Memory };

function roll(
  bot: Bot,
  mem: Memory,
  sides: number,
  count: number,
): { reply: Reply; mem: Memory; max: boolean } {
  const n = Math.max(1, Math.min(count, 10));
  const s = Math.max(2, Math.min(sides, 1000));
  const rolls = Array.from(
    { length: n },
    () => 1 + Math.floor(Math.random() * s),
  );
  const total = rolls.reduce((a, b) => a + b, 0);
  const max = n === 1 && total === s;
  const text =
    n > 1
      ? `🎲 **${USER.name}** rolled ${rolls.join(" + ")} = **${total}**`
      : `🎲 **${USER.name}** rolled a d${s}: **${total}**${max ? " — natural max! ✨" : ""}`;
  return {
    max,
    mem: {
      ...mem,
      rolls: Number(mem.rolls ?? 0) + n,
      best: Math.max(Number(mem.best ?? 0), ...rolls),
    },
    reply: {
      content: voiced(bot.voice, text),
      rows: [
        [
          {
            type: "button",
            id: `roll:${s}:${n}`,
            label: "Roll again",
            style: "primary",
            emoji: "🎲",
          },
        ],
      ],
    },
  };
}
function trivia(mem: Memory): Outcome {
  const category = String(mem.category ?? "general");
  const list = TRIVIA[category] ?? TRIVIA.general;
  const index = Number(mem.next ?? 0) % list.length;
  const item = list[index];
  const answers: Component[] = item.answers.map((label, a) => ({
    type: "button",
    id: `answer:${category}:${index}:${a}`,
    label,
    style: "secondary",
  }));
  return {
    mem: { ...mem, next: index + 1 },
    reply: {
      embeds: [
        {
          title: "🧠 Trivia time",
          description: item.q,
          color: "#f5a623",
          footer: "First right answer gets a point",
        },
      ],
      rows: [
        answers,
        [
          {
            type: "select",
            id: "category",
            placeholder: "Change the category",
            options: [
              { label: "General", value: "general" },
              { label: "Animals", value: "animals" },
            ],
          },
        ],
      ],
    },
  };
}
const stats = (mem: Memory, ephemeral: boolean): Reply => ({
  ephemeral,
  embeds: [
    {
      title: `${USER.name}'s luck`,
      color: "#5865f2",
      fields: [
        { name: "Rolls", value: String(mem.rolls ?? 0), inline: true },
        { name: "Best roll", value: String(mem.best ?? "—"), inline: true },
      ],
      footer: "Counts every roll in this server",
    },
  ],
});

// What the draft does with one event. Bots see every message in their own
// channel, so a message may get no reply at all.
function runBot(bot: Bot, mem: Memory, input: TestInput): Outcome {
  const v = (t: string) => voiced(bot.voice, t);
  if (input.kind === "interaction") {
    const [kind, a, b, c] = input.id.split(":");
    if (kind === "roll") {
      const r = roll(bot, mem, Number(a), Number(b));
      return { reply: r.reply, mem: r.mem };
    }
    if (kind === "answer") {
      const item = (TRIVIA[a] ?? TRIVIA.general)[Number(b)];
      const right = Number(c) === item.correct;
      return {
        mem: right ? { ...mem, points: Number(mem.points ?? 0) + 1 } : mem,
        reply: {
          ephemeral: true,
          content: right
            ? "✅ Correct! +1 point"
            : `❌ Not quite. It was **${item.answers[item.correct]}**.`,
        },
      };
    }
    if (kind === "category")
      return {
        mem: { ...mem, category: input.value ?? "general", next: 0 },
        reply: {
          ephemeral: true,
          content: `Got it: the next questions are about **${input.label}**.`,
        },
      };
    if (kind === "fact") {
      const n = Number(mem.fact ?? 0);
      return {
        mem: { ...mem, fact: n + 1 },
        reply: {
          content: v(`💡 ${FACTS[n % FACTS.length]}`),
          rows: [
            [
              {
                type: "button",
                id: "fact:next",
                label: "Another one",
                style: "secondary",
              },
            ],
          ],
        },
      };
    }
    return { mem };
  }
  if (input.kind === "command") {
    const o = input.options;
    switch (input.name) {
      case "roll": {
        const r = roll(bot, mem, Number(o.sides ?? 20), Number(o.count ?? 1));
        return { reply: r.reply, mem: r.mem };
      }
      case "stats":
        return { mem, reply: stats(mem, true) };
      case "trivia":
        return trivia(mem);
      case "score":
        return {
          mem,
          reply: {
            ephemeral: true,
            content: `You have **${mem.points ?? 0}** points 🏅`,
          },
        };
      case "welcome":
        return {
          mem,
          reply: {
            embeds: [
              {
                title: v(`Welcome, ${String(o.who ?? "friend")}! 👋`),
                description:
                  "We're glad you're here. Grab a role in **#roles** and say hi in **#general**.",
                color: "#57f287",
              },
            ],
          },
        };
      case "rules":
        return { mem, reply: { ephemeral: true, embeds: [RULES] } };
      case "fact":
        return runBot(bot, mem, {
          kind: "interaction",
          id: "fact:next",
          label: "fact",
        });
      case "hello":
        return {
          mem,
          reply: { content: v(`Hi ${USER.name}! 👋 Nice to see you.`) },
        };
      case "ping":
        return { mem, reply: { content: v("Pong! 🏓") } };
    }
    return { mem };
  }
  // A message: its name at the start is optional in its own channel.
  const text = input.text
    .replace(new RegExp(`^\\s*@?${escapeRe(bot.name)}[,:]?\\s*`, "i"), "")
    .trim();
  const l = text.toLowerCase();
  switch (bot.behavior) {
    case "dice": {
      const m = l.match(/^roll\b\s*(\d+)?\s*d?\s*(\d+)?/);
      if (m) {
        const count = m[2] ? Number(m[1] ?? 1) : 1;
        const sides = Number(m[2] ?? m[1] ?? 20);
        const r = roll(bot, mem, sides, count);
        return { reply: r.reply, mem: r.mem, react: r.max ? "✨" : undefined };
      }
      if (/^stats\b/.test(l)) return { mem, reply: stats(mem, false) };
      return { mem };
    }
    case "trivia":
      if (/^(trivia|question|quiz)\b/.test(l)) return trivia(mem);
      if (/^score\b/.test(l))
        return {
          mem,
          reply: {
            content: `${USER.name} has **${mem.points ?? 0}** points 🏅`,
          },
        };
      return { mem };
    case "welcome":
      if (/^rules\b/.test(l)) return { mem, reply: { embeds: [RULES] } };
      if (/\b(hi|hello|hey)\b/.test(l)) return { mem, react: "👋" };
      return { mem };
    case "facts":
      if (/\bfact\b/.test(l))
        return runBot(bot, mem, {
          kind: "interaction",
          id: "fact:next",
          label: "fact",
        });
      return { mem };
    default:
      if (/\b(hi|hello|hey)\b/.test(l))
        return { mem, reply: { content: v(`👋 Hi ${USER.name}!`) } };
      if (/^ping\b/.test(l)) return { mem, reply: { content: v("Pong! 🏓") } };
      return { mem };
  }
}

export function testTurn(s: State, botId: string, input: TestInput): Step[] {
  const bot = findBot(s, botId);
  if (!bot) return [];
  const mine: PgMessage | null =
    input.kind === "message"
      ? { id: uid(), at: iso(), from: "you", text: input.text }
      : null;
  const add = (st: State, ...m: PgMessage[]): State => ({
    ...st,
    playground: {
      ...st.playground,
      [botId]: [...(st.playground[botId] ?? []), ...m],
    },
  });
  const trigger =
    input.kind === "command"
      ? `used ${commandText(bot, input.name)}`
      : input.kind === "interaction"
        ? `${input.value ? "picked" : "clicked"} ${input.label}`
        : input.text;
  return [
    step(0, (st) => (mine ? add(st, mine) : st)),
    step(250, (st) => ({ ...st, botTyping: botId })),
    step(650, (st) => {
      const b = findBot(st, botId);
      if (!b) return st;
      const r = runBot(b, st.memory[botId] ?? {}, input);
      let next: State = {
        ...st,
        botTyping: null,
        memory: { ...st.memory, [botId]: r.mem },
      };
      if (r.react && mine)
        next = {
          ...next,
          playground: {
            ...next.playground,
            [botId]: (next.playground[botId] ?? []).map((m) =>
              m.id === mine.id
                ? { ...m, reactions: [...(m.reactions ?? []), r.react!] }
                : m,
            ),
          },
        };
      if (r.reply)
        return add(next, {
          id: uid(),
          at: iso(),
          from: "bot",
          reply: r.reply,
          trigger,
        });
      if (r.react) return next;
      return add(next, {
        id: uid(),
        at: iso(),
        from: "system",
        text:
          input.kind === "message"
            ? `${b.name} saw that but didn't answer. Type / to see its commands.`
            : `${b.name} finished without replying.`,
      });
    }),
  ];
}
export function resetTestData(s: State, botId: string): State {
  const bot = findBot(s, botId);
  return {
    ...s,
    memory: { ...s.memory, [botId]: {} },
    playground: {
      ...s.playground,
      [botId]: [
        ...(s.playground[botId] ?? []),
        {
          id: uid(),
          at: iso(),
          from: "system",
          text: `Test data reset. ${bot?.name ?? "The bot"} starts fresh.`,
        },
      ],
    },
  };
}
