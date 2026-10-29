import { readFileSync } from "node:fs";

/**
 * BUILDER_PROMPT `lean`: camel-builder (and its workers) told only who they are, the rules that always hold, and an
 * index of guides, which `read_guide` answers when their moment comes. The guides are the sections (or a section's
 * bullets) of the same docs `full`'s prompt is (docs/builder.md, docs/bot-authoring.md), plus docs/guides.md's few of
 * their own: one source for both modes. Rules a draft's code can be checked for are `check`'s warnings instead
 * (draft-lint.ts), which carry their own guide text.
 */

const doc = (name: string) => readFileSync(new URL(`../../docs/${name}`, import.meta.url), "utf8");
const DOCS = { builder: doc("builder.md"), authoring: doc("bot-authoring.md"), guides: doc("guides.md"), lean: doc("builder-lean.md"), worker: doc("bot-worker.md") };
type Doc = keyof typeof DOCS;

/** The prompt modes BUILDER_PROMPT takes: `full` (the default, docs/builder.md and docs/bot-authoring.md whole) and `lean`. */
export const PROMPT_MODES = ["full", "lean"] as const;
export type PromptMode = typeof PROMPT_MODES[number];
/** BUILDER_PROMPT as a mode: `full` when unset or empty, an error for anything else. */
export function promptMode(value: string | undefined): PromptMode {
  if (!value) return "full";
  if (!(PROMPT_MODES as readonly string[]).includes(value)) throw new Error(`BUILDER_PROMPT is one of ${PROMPT_MODES.join(", ")}: not "${value}"`);
  return value as PromptMode;
}

/** A markdown doc's `## ` sections by heading: each its text after the heading line, trimmed. */
export function sectionsOf(markdown: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const part of markdown.split(/^(?=## )/m).filter(part => part.startsWith("## "))) {
    const end = part.indexOf("\n");
    sections.set(part.slice(3, end).trim(), part.slice(end + 1).trim());
  }
  return sections;
}

/**
 * A section's text before its first top-level bullet, and its top-level bullets (each with its indented lines, and the
 * blank lines between them: a bullet's own paragraphs and code blocks).
 */
export function bulletsOf(section: string): { intro: string; bullets: string[] } {
  const lines = section.split("\n");
  const first = lines.findIndex(line => line.startsWith("- "));
  if (first < 0) return { intro: section, bullets: [] };
  const bullets: string[] = [];
  let rest = "", blanks = "";
  for (const line of lines.slice(first)) {
    if (!line.trim()) { blanks += "\n"; continue; }
    if (line.startsWith("- ")) bullets.push(line);
    else if (/^\s/.test(line) && !rest) bullets[bullets.length - 1] += `${blanks}\n${line}`;
    else rest += `${blanks}${line}\n`; // a paragraph after the bullets
    blanks = "";
  }
  if (rest.trim()) bullets.push(rest.trim());
  return { intro: lines.slice(0, first).join("\n").trim(), bullets };
}

/**
 * Where a guide's text is: a doc's section, whole, or only its intro (`intro: true`) and the bullets starting with one
 * of `bullets` (after `- `).
 */
interface Part { doc: Doc; section: string; intro?: boolean; bullets?: readonly string[] }

/** A topic: when to read it (its index line), who reads it (`code`: workers too), and its parts, in order. */
interface Topic { when: string; code: boolean; parts: readonly Part[] }

const B = (section: string, more: Omit<Part, "doc" | "section"> = {}): Part => ({ doc: "builder", section, ...more });
const A = (section: string): Part => ({ doc: "authoring", section });
/** bot-authoring.md's section on events, split: its bullet on several camel bots in one server is `messages`'. */
const EVENTS = "How events and your writes fit together";

/** Every guide, in the index's order. Each part of the full prompt is in one at least (tests/builder-guides.test.ts). */
export const TOPICS = {
  drafts: { when: "drafts: open_bot, check, save, preview kinds/options, preview_data, logs, versions", code: true, parts: [B("How you work"), { doc: "guides", section: "Previews" }] },
  conversation: { when: "which bot, ask_user, unanswered cards, DMs, ChatGPT, workers for several bots", code: false, parts: [B("Which bot"), B("Build first, ask little"), { doc: "guides", section: "DMs with camelBot" }, B("Several bots at once: workers")] },
  module: { when: "before coding: files, manifest, commands, handlers, events, CPU and time", code: true, parts: [B("The bot module"), { doc: "guides", section: "Module example" }, { doc: "authoring", section: EVENTS, bullets: ["Slash commands work in servers"] }, { doc: "guides", section: "User installs" }] },
  templates: { when: "before changing a bot made from templates (bot.ts composing lib/ modules): modules, core's helpers", code: true, parts: [{ doc: "guides", section: "Templates: bots made of modules" }] },
  messages: { when: "before writing or changing a `message` handler", code: true, parts: [{ doc: "guides", section: "Messages" }, { doc: "authoring", section: EVENTS, bullets: ["**Several camel bots in one server"] }] },
  replies: { when: "before rich replies: sends, edits, embeds, buttons, selects, forms, panels, files", code: true, parts: [B("ctx", { intro: true, bullets: ["`ctx.reply(", "`ephemeral`", "Forms:", "Build panels"] }), { doc: "guides", section: "Forms from selects" }, { doc: "guides", section: "Chat in DMs" }] },
  ai: { when: "before using ctx.ai, .decide, .transcribe, .images or .fetch", code: true, parts: [B("ctx", { intro: true, bullets: ["`ctx.ai`, `ctx.transcribe`"] }), { doc: "guides", section: "Deciding with ctx.decide: moderation, classifying, routing" }] },
  games: { when: "Minecraft/Bedrock/Source/FiveM", code: true, parts: [{ doc: "guides", section: "Game servers" }] },
  agents: { when: "before conversations (support, channel helpers) or bot tools: agents", code: true, parts: [B("Agents: conversations with tools"), { doc: "guides", section: "Agent example" }] },
  storage: { when: "before ctx.sql/ctx.kv: API, event transactions, SQL rules, limits, errors", code: true, parts: [A("The API"), { doc: "guides", section: "Storage calls" }, { doc: "authoring", section: EVENTS, bullets: ["Each handler run", "Messages reach a bot", "**Discord actions are not transactional**"] }, A("Rules for your SQL"), A("Limits")] },
  webhooks: { when: "inbound webhooks, signatures", code: true, parts: [{ doc: "guides", section: "Inbound webhooks" }] },
  feeds: { when: "RSS/Atom/YouTube", code: true, parts: [{ doc: "guides", section: "Feeds" }] },
  schedules: { when: "later, repeating: schedules, alarms", code: true, parts: [B("ctx", { bullets: ["`ctx.schedule.at("] }), A("Schedules and alarms")] },
  channels: { when: "before threads/channels (tickets) or history", code: true, parts: [A("Threads, channels and history"), { doc: "guides", section: "Tickets" }] },
  moderation: { when: "before kicks, bans, timeouts, roles, reactions, members, purges, server info, voice, boosts, invites, audit log", code: true, parts: [A("Moderation, roles, reactions and members"), { doc: "guides", section: "Server, voice, boosts, invites and the audit log" }] },
  twitch: { when: "before a Twitch bot: go-live alerts, reads", code: true, parts: [B("ctx", { bullets: ["Twitch:"] }), { doc: "guides", section: "Twitch alerts" }] },
  roblox: { when: "Roblox verification, ranks, groups, games, ER:LC", code: true, parts: [B("ctx", { bullets: ["Roblox"] }), { doc: "guides", section: "Roblox" }] },
  "join-servers": { when: "before adding consenting people to servers: authorize links, join buttons, verification; own apps only", code: true, parts: [{ doc: "guides", section: "Adding people to servers" }] },
  "voice-character": { when: "before choosing a realtime provider or character voice: IDs, previews, library ownership", code: true, parts: [{ doc: "guides", section: "Voice characters" }] },
  voice: { when: "before voice: listen, ctx.voice, realtime model, persona, transcripts", code: true, parts: [{ doc: "guides", section: "Talking in voice" }] },
  "voice-bots": { when: "before voice bots (characters, companions, note takers, game hosts): questions, /join, /leave, tests", code: true, parts: [{ doc: "guides", section: "Voice bots: characters, hosts, companions" }] },
  settings: { when: "before create_bot, update_bot or set_bot_profile: names, descriptions, looks, made-with line", code: false, parts: [B("Settings", { intro: true, bullets: ["A name with spaces", "A name refused", "`set_bot_profile`", "Camel ends"] })] },
  installs: { when: "adding to servers/channels, \"it doesn't get my messages\", who can add it", code: false, parts: [B("Settings", { bullets: ["Who can add a bot", "\"It doesn't get my messages\"", "A bot answering messages where", "A bot posts only", "Channels are theirs"] })] },
  "own-apps": { when: "own Discord apps: switching, tokens/secrets, Message Content, presence, broken connections", code: false, parts: [B("Settings", { bullets: ["`switch_app`", "An own-app bot's", "Offer their own Discord app"] }), B("Tokens and other people's text")] },
  pictures: { when: "before drawing a bot's picture or banner", code: false, parts: [B("Settings", { bullets: ["`draw_picture`", "`set_bot_profile`"] })] },
  releases: { when: "before publish_bot, rollback_bot, delete_bot, uninstall or remove_app", code: false, parts: [B("Releases wait for the person's click")] },
  limits: { when: "before saying it can't: camel-bots and Discord limits, capabilities, API keys", code: true, parts: [{ doc: "guides", section: "Limits" }, { doc: "guides", section: "Outside APIs and their keys" }] },
  problems: { when: "camel-bots itself misbehaving (not bot code), or a reported bug or feedback: report_issue", code: false, parts: [B("Problems with camel-bots itself")] },
} as const satisfies Record<string, Topic>;
export type GuideTopic = keyof typeof TOPICS;

/** The text of a part. A section or bullet a part names that isn't there is an error (at load, by GUIDES). */
function partText({ doc, section, intro, bullets }: Part): string {
  const text = sectionsOf(DOCS[doc]).get(section);
  if (text === undefined) throw new Error(`docs: no section "${section}" for a guide`);
  if (!bullets) return `## ${section}\n\n${text}`;
  const split = bulletsOf(text);
  const kept = bullets.map(start => {
    const found = split.bullets.filter(bullet => bullet.slice(2).startsWith(start));
    if (found.length !== 1) throw new Error(`docs: "${section}" has ${found.length} bullets starting ${start}`);
    return found[0];
  });
  return [`## ${section}`, ...(intro && split.intro ? [split.intro] : []), kept.join("\n")].join("\n\n");
}

/** Each topic's text, made once (a doc lacking a part fails here, at load). */
export const GUIDES: Readonly<Record<GuideTopic, string>> = Object.freeze(Object.fromEntries(
  Object.entries(TOPICS).map(([name, topic]) => [name, `# ${name}\n\n${(topic.parts as readonly Part[]).map(partText).join("\n\n")}\n`]),
) as Record<GuideTopic, string>);

/**
 * A line of a prompt or guide about templates (BUILDER_TEMPLATES): every one names `use_template`, and is a line of its
 * own (a bullet on one line), so it is left out whole when templates are off.
 */
export const TEMPLATE_LINE = /^.*`use_template`.*\n/m;
/** A prompt or guide's text without its lines about templates. */
export const withoutTemplates = (text: string) => text.replace(new RegExp(TEMPLATE_LINE.source, "gm"), "");
/** The topics there are: all of them, or without `templates` when templates are off. */
export const topicNames = (templates = true): GuideTopic[] => (Object.keys(TOPICS) as GuideTopic[]).filter(name => templates || name !== "templates");

/** The index of topics, one line each: all of them for camel-builder, the ones about code for a worker. */
export function guideIndex(who: "builder" | "worker", templates = true): string {
  return topicNames(templates).filter(name => who === "builder" || TOPICS[name].code).map(name => `- \`${name}\`: ${TOPICS[name].when}`).join("\n");
}

/** read_guide's answer: the topic's text; for an unknown one (or `templates` with templates off), the index. */
export function readGuide(topic: string, who: "builder" | "worker" = "builder", templates = true): string {
  if (!(topicNames(templates) as string[]).includes(topic)) return `No guide "${topic}". Topics:\n${guideIndex(who, templates)}\n`;
  const text = GUIDES[topic as GuideTopic];
  return templates ? text : withoutTemplates(text);
}

const leanSections = sectionsOf(DOCS.lean);
const leanSection = (name: string) => `## ${name}\n\n${leanSections.get(name)}`;

/** camel-builder's prompt in `lean`: docs/builder-lean.md, then the index. */
export const leanBuilderInstructions = (templates = true) => withTemplates(`${DOCS.lean.trimEnd()}\n\n${guideIndex("builder", templates)}\n`, templates);
export const LEAN_BUILDER_INSTRUCTIONS = leanBuilderInstructions();

/** A worker's prompt in `lean`: docs/bot-worker.md, then builder-lean.md's sections about code, and the code topics' index. */
export const leanWorkerInstructions = (templates = true) =>
  withTemplates(`${DOCS.worker.trimEnd()}\n\n${leanSection("Working on code")}\n\n${leanSection("Guides")}\n\n${guideIndex("worker", templates)}\n`, templates);
export const LEAN_WORKER_INSTRUCTIONS = leanWorkerInstructions();

function withTemplates(text: string, templates: boolean) {
  return templates ? text : withoutTemplates(text);
}
