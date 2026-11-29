import { readFileSync } from "node:fs";

/**
 * BUILDER_PROMPT `lean`: camel-builder (and its workers) told only who they are, the rules that always hold, and an
 * index of guides, which `read_guide` answers when their moment comes. The guides are the sections (or a section's
 * bullets) of the same docs `full`'s prompt is (docs/builder.md, docs/bot-authoring.md), plus docs/guides.md's few of
 * their own: one source for both modes. Rules a draft's code can be checked for are `check`'s warnings instead
 * (draft-lint.ts), which carry their own guide text.
 */

/** A guide's index line, `<!-- index: topic: when to read it -->`: in its source section, out of every prompt and guide. */
const INDEX_LINE = /^<!-- index: ([a-z][a-z0-9-]*): (.+) -->\n?/gm;
const rawDoc = (name: string) => readFileSync(new URL(`../../docs/${name}`, import.meta.url), "utf8");
/** A doc as prompts and guides use it: without its index lines. */
export const guideDoc = (name: string): string => rawDoc(name).replace(INDEX_LINE, "");
const NAMES = { builder: "builder.md", authoring: "bot-authoring.md", guides: "guides.md", lean: "builder-lean.md", worker: "bot-worker.md" } as const;
type Doc = keyof typeof NAMES;
const RAW = Object.fromEntries(Object.entries(NAMES).map(([key, name]) => [key, rawDoc(name)])) as Record<Doc, string>;
const DOCS = Object.fromEntries(Object.entries(RAW).map(([key, text]) => [key, text.replace(INDEX_LINE, "")])) as Record<Doc, string>;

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

/** A topic: who reads it (`code`: workers too), and its parts, in order. Index lines live in those sections. */
interface Topic { code: boolean; parts: readonly Part[] }

const B = (section: string, more: Omit<Part, "doc" | "section"> = {}): Part => ({ doc: "builder", section, ...more });
const A = (section: string): Part => ({ doc: "authoring", section });
/** bot-authoring.md's section on events, split: its bullet on several camel bots in one server is `messages`'. */
const EVENTS = "How events and your writes fit together";
const MODERATION = "Moderation, roles, reactions and members";

/**
 * Every guide, in the index's order. Each part of the full prompt is in one at least (tests/builder-guides.test.ts).
 * A new guide: its text in a section (docs/guides.md's, for text no prompt has), its entry here, and its index line
 * (INDEX_LINE) under one of its sections' headings. Index lines change no prompt but the index.
 */
export const TOPICS = {
  pages: { code: true, parts: [{ doc: "guides", section: "Pages" }] },
  "pages-forms": { code: true, parts: [{ doc: "guides", section: "Page forms" }] },
  "server-data": { code: true, parts: [{ doc: "guides", section: "Per-server data" }] },
  drafts: { code: true, parts: [B("How you work"), { doc: "guides", section: "Previews" }, { doc: "authoring", section: MODERATION, bullets: ["Previews change nothing"] }] },
  conversation: { code: false, parts: [B("Which bot"), B("Build first, ask little"), { doc: "guides", section: "DMs with camelBot" }, B("Several bots at once")] },
  module: { code: true, parts: [B("The bot module"), { doc: "guides", section: "Module example" }, { doc: "authoring", section: EVENTS, bullets: ["Slash commands work in servers"] }, { doc: "guides", section: "User installs" }] },
  templates: { code: true, parts: [{ doc: "guides", section: "Templates: bots made of modules" }] },
  messages: { code: true, parts: [{ doc: "guides", section: "Messages" }, { doc: "authoring", section: EVENTS, bullets: ["**Several camel bots in one server"] }] },
  replies: { code: true, parts: [B("ctx", { intro: true, bullets: ["`ctx.reply(", "`ephemeral`", "Forms:", "Build panels"] }), { doc: "guides", section: "Forms from selects" }, { doc: "guides", section: "Chat in DMs" }, { doc: "guides", section: "Messages and mentions" }, { doc: "guides", section: "Owner DMs" }] },
  ai: { code: true, parts: [B("ctx", { intro: true, bullets: ["`ctx.ai`, `ctx.transcribe`"] }), { doc: "guides", section: "Deciding with ctx.decide: moderation, classifying, routing" }] },
  games: { code: true, parts: [{ doc: "guides", section: "Game servers" }] },
  agents: { code: true, parts: [B("Agents: conversations with tools"), { doc: "guides", section: "Agent example" }] },
  storage: { code: true, parts: [{ doc: "guides", section: "Configuration" }, A("The API"), { doc: "guides", section: "Storage calls" }, { doc: "authoring", section: EVENTS, bullets: ["Each handler run", "Messages reach a bot", "**Discord actions are not transactional**"] }, A("Rules for your SQL"), A("Limits")] },
  webhooks: { code: true, parts: [{ doc: "guides", section: "Inbound webhooks" }] },
  feeds: { code: true, parts: [{ doc: "guides", section: "Feeds" }] },
  schedules: { code: true, parts: [B("ctx", { bullets: ["`ctx.schedule.at("] }), A("Schedules and alarms"), { doc: "guides", section: "Digests" }] },
  channels: { code: true, parts: [A("Threads, channels and history"), { doc: "guides", section: "Tickets" }, { doc: "guides", section: "Commands and forms a page sets" }] },
  moderation: { code: true, parts: [{ doc: "authoring", section: MODERATION, intro: true, bullets: ["30 actions", "Pings users", "`reactions: true`", "`members: true`", "`messages: true`"] }, { doc: "guides", section: "Server, voice, boosts, invites and the audit log" }] },
  twitch: { code: true, parts: [B("ctx", { bullets: ["Twitch:"] }), { doc: "guides", section: "Twitch alerts" }] },
  roblox: { code: true, parts: [B("ctx", { bullets: ["Roblox"] }), { doc: "guides", section: "Roblox" }] },
  "join-servers": { code: true, parts: [{ doc: "guides", section: "Adding people to servers" }] },
  "voice-character": { code: true, parts: [{ doc: "guides", section: "Voice characters" }] },
  voice: { code: true, parts: [{ doc: "guides", section: "Talking in voice" }, { doc: "authoring", section: MODERATION, bullets: ["Voice:"] }] },
  "voice-bots": { code: true, parts: [{ doc: "guides", section: "Voice bots: characters, hosts, companions" }] },
  settings: { code: false, parts: [B("Settings", { intro: true, bullets: ["Transfer ownership", "A name with spaces", "A name refused", "`set_bot_profile`", "Camel ends"] })] },
  installs: { code: false, parts: [B("Settings", { bullets: ["Who can add a bot", "\"It doesn't get my messages\"", "A bot answering messages where", "A bot posts only", "Channels are theirs"] })] },
  "own-apps": { code: false, parts: [B("Settings", { bullets: ["`switch_app`", "An own-app bot's", "Offer their own Discord app"] }), B("Tokens and other people's text")] },
  pictures: { code: false, parts: [B("Settings", { bullets: ["`draw_picture`", "`set_bot_profile`"] })] },
  releases: { code: false, parts: [B("Releases wait for the person's click")] },
  limits: { code: true, parts: [{ doc: "guides", section: "Limits" }, { doc: "guides", section: "Outside APIs and their keys" }] },
  problems: { code: false, parts: [B("Problems with camel-bots itself")] },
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

/** Index budgets (October 2026: longest line 127, all 2,310 for 28 guides). */
export const INDEX_LINE_MAX = 130, INDEX_MAX = 2_500;

/**
 * The index from the docs' index lines: each topic's, in one of its parts' sections, at most INDEX_LINE_MAX characters
 * as listed and INDEX_MAX in all. A missing, doubled, stray or long line is an error, at load.
 */
export function buildGuideIndex(topics: Readonly<Record<string, Topic>>, docs: Readonly<Record<Doc, string>>): Record<"builder" | "worker", string> {
  const sections = Object.fromEntries(Object.entries(docs).map(([name, text]) => [name, sectionsOf(text)])) as Record<Doc, Map<string, string>>;
  const lines = Object.entries(topics).map(([name, topic]) => {
    const texts = new Set(topic.parts.map(part => sections[part.doc].get(part.section) ?? ""));
    const found = [...texts].flatMap(text => [...text.matchAll(INDEX_LINE)]).filter(match => match[1] === name);
    if (found.length !== 1) throw new Error(`docs: guide "${name}" has ${found.length} index lines in its sections; it needs one: <!-- index: ${name}: when to read it -->`);
    const line = `- \`${name}\`: ${found[0][2].trim()}`;
    if (line.length > INDEX_LINE_MAX) throw new Error(`docs: guide "${name}"'s index line is ${line.length} characters; at most ${INDEX_LINE_MAX}`);
    return { line, code: topic.code };
  });
  const all = Object.values(docs).flatMap(text => [...text.matchAll(INDEX_LINE)].map(match => match[1]));
  if (all.length !== lines.length) throw new Error(`docs: index lines outside their guide's sections: ${all.filter((name, i) => !Object.hasOwn(topics, name) || all.indexOf(name) !== i).join(", ")}`);
  const builder = lines.map(({ line }) => line).join("\n");
  if (builder.length > INDEX_MAX) throw new Error(`docs: the guide index is ${builder.length} characters; at most ${INDEX_MAX}`);
  return { builder, worker: lines.filter(({ code }) => code).map(({ line }) => line).join("\n") };
}

const INDEX = buildGuideIndex(TOPICS, RAW);
/** The index of topics, one line each: all of them for camel-builder, the ones about code for a worker; without the `templates` line when templates are off. */
export const guideIndex = (who: "builder" | "worker", templates = true): string =>
  templates ? INDEX[who] : INDEX[who].split("\n").filter(line => !line.startsWith("- `templates`: ")).join("\n");

/** read_guide's answer: the topic's text; for an unknown one (or `templates` with templates off), the index. */
export function readGuide(topic: string, who: "builder" | "worker" = "builder", templates = true): string {
  if (!(topicNames(templates) as string[]).includes(topic)) return `No guide "${topic}". Topics:\n${guideIndex(who, templates)}\n`;
  const text = topic === "drafts" && who === "worker"
    ? GUIDES.drafts.replace(partText({ doc: "builder", section: "How you work" }), partText({ doc: "worker", section: "How you work" }))
    : GUIDES[topic as GuideTopic];
  return templates ? text : withoutTemplates(text);
}

const leanSections = sectionsOf(DOCS.lean);
const leanSection = (name: string) => `## ${name}\n\n${leanSections.get(name)}`;

/** camel-builder's prompt in `lean`: docs/builder-lean.md, then the index. */
export const leanBuilderInstructions = (templates = true) => withTemplates(`${DOCS.lean.replace(/## Working on code[\s\S]*?(?=## Guides)/, "").trimEnd()}\n\n${guideIndex("builder", templates)}\n`, templates);
export const LEAN_BUILDER_INSTRUCTIONS = leanBuilderInstructions();

/** A worker's prompt in `lean`: docs/bot-worker.md, then builder-lean.md's sections about code, and the code topics' index. */
export const leanWorkerInstructions = (templates = true) =>
  withTemplates(`${DOCS.worker.trimEnd()}\n\n${leanSection("Working on code")}\n\n${leanSection("Guides")}\n\n${guideIndex("worker", templates)}\n`, templates);
export const LEAN_WORKER_INSTRUCTIONS = leanWorkerInstructions();

/**
 * Lean `camel-builder` v2 core prompt when CamelRun v2 First-Class Skills are enabled:
 * uses `docs/builder-lean.md`'s identity and `## The person` rules, strips the legacy `/bot` direct-editing,
 * `## Working on code`, and `## Guides` (`read_guide` / `read_sdk_reference`) sections since CamelRun injects
 * `<skills>` automatically.
 */
export function leanBuilderV2Core(templates = true): string {
  const core = DOCS.lean
    .replace(/## Delegating code[\s\S]*$/, "")
    .replace(
      "Before saying it can't be done: `read_sdk_reference` and the `limits` guide.",
      "Before saying it can't be done: check your `<skills>` (`read_skill` / `search_skills`, including `camel-bots/drafts-templates`).",
    )
    .replace("(`limits` guide)", "(`camel-bots/drafts-templates` skill)")
    .trimEnd();
  return withTemplates(`${core}\n`, templates);
}

/** Essential hard safety and workflow rules from `docs/builder-lean.md`'s `## Working on code`, adapted for v2 workspace agents. */
export function leanV2CodeRules(templates = true): string {
  const { bullets } = bulletsOf(leanSections.get("Working on code") ?? "");
  const kept = bullets.filter(bullet =>
    !bullet.startsWith("- The bot's draft is at `/bot`")
    && !bullet.startsWith("- Call your tools directly, by their names"),
  );
  kept.push("- Use `read` with `offset` and `limit` on large files to avoid reading unnecessary lines.");
  return withTemplates(`## Working on code\n\n${kept.join("\n")}\n`, templates);
}

/**
 * Lean `bot-manager` v2 core prompt when CamelRun v2 First-Class Skills are enabled:
 * `docs/bot-manager.md` (adapted for workspace-relative CamelFS paths, without the legacy footer)
 * plus the essential hard safety/workflow rules from `docs/builder-lean.md`'s `## Working on code`.
 */
export function leanManagerV2Core(templates = true): string {
  const base = guideDoc("bot-manager.md")
    .replace(/\n*The rest is camel-builder's own guide[\s\S]*$/, "")
    .replaceAll("with its draft at `/bot`", "in its CamelFS workspace")
    .replaceAll("Reread `/bot/NOTES.md`", "Reread `NOTES.md`")
    .replaceAll("Your bot is always open at `/bot`", "Your bot's repository is mounted at the workspace root")
    .trimEnd();
  return withTemplates(`${base}\n\n${leanV2CodeRules(templates)}`, templates);
}

/**
 * Lean v2 `bot-worker` core prompt when CamelRun v2 First-Class Skills are enabled:
 * `docs/bot-worker.md`'s role and `## Your task` plus the essential hard safety/workflow rules.
 */
export function leanWorkerV2Core(templates = true): string {
  const base = DOCS.worker
    .replace(/\n*The rest is camel-builder's own guide[\s\S]*$/, "")
    .replaceAll("whose draft is at `/bot`", "in its CamelFS workspace")
    .replaceAll("Read `/bot/NOTES.md`", "Read `NOTES.md`")
    .replaceAll("Your bot is always open at `/bot`", "Your bot's repository is mounted at the workspace root")
    .trimEnd();
  return withTemplates(`${base}\n\n${leanV2CodeRules(templates)}`, templates);
}

function withTemplates(text: string, templates: boolean) {
  return templates ? text : withoutTemplates(text);
}
