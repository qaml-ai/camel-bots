import { createHash } from "node:crypto";
import ts from "typescript";
import { BOT_SDK } from "../runtime/typecheck.ts";
import { GUIDES, TOPICS, guideDoc, sectionsOf, withoutTemplates, type GuideTopic } from "./guides.ts";

/** Namespace prefix for all camel-bots skills stored in CamelRun v2 (`GET /v2/skills?prefix=camel-bots/`). */
export const CAMEL_BOTS_SKILL_PREFIX = "camel-bots/";

export const SKILL_READ_HINT = "Use `read_skill` with `name` for camel-bots skills and `read` with `path` for files.";

/** A single CamelRun v2 skill package generated from docs/ and src/runtime/bot-sdk.d.ts. */
export interface SkillPackage {
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly markdown: string;
  readonly files?: Readonly<Record<string, string>>;
  /** Guide topics from `src/api/guides.ts` covered by this skill. */
  readonly topics: readonly GuideTopic[];
}

export interface CamelRunSkillInput {
  name?: string;
  description?: string;
  tags?: string[];
  markdown: string;
  files?: Record<string, string>;
}

export interface CamelRunSkillSummary {
  slug: string;
  name?: string;
  description?: string;
  tags?: string[];
  version?: number;
  contentHash?: string;
  files?: string[];
  createdAt?: number | string;
  updatedAt?: number | string;
}

export interface CamelRunSkillsClient {
  listSkills(prefix?: string, signal?: AbortSignal): Promise<CamelRunSkillSummary[]>;
  upsertSkill(slug: string, input: CamelRunSkillInput, signal?: AbortSignal): Promise<CamelRunSkillSummary>;
  deleteSkill(slug: string, signal?: AbortSignal): Promise<{ ok: boolean; deleted: boolean }>;
}

/** CAMELRUN_SKILLS env switch: enabled ("on" or unset) unless explicitly "off". */
export function camelRunSkillsEnabled(value: string | undefined): boolean {
  if (!value || value === "on") return true;
  if (value === "off") return false;
  throw new Error(`CAMELRUN_SKILLS is on or off: not "${value}"`);
}

/** Encode a slash-namespaced skill slug cleanly (preserving `/` separators). */
export function encodeSkillSlug(slug: string): string {
  return slug.split("/").map(encodeURIComponent).join("/");
}

/** A parsed top-level declaration from `src/runtime/bot-sdk.d.ts`. */
export interface ParsedSdkDeclaration {
  readonly scope: "camel-bots" | "@camel/ui" | "global";
  readonly names: readonly string[];
  readonly text: string;
}

function statementNames(stmt: ts.Statement, sf: ts.SourceFile): string[] {
  if (
    ts.isInterfaceDeclaration(stmt)
    || ts.isTypeAliasDeclaration(stmt)
    || ts.isFunctionDeclaration(stmt)
    || ts.isClassDeclaration(stmt)
    || ts.isEnumDeclaration(stmt)
  ) {
    return stmt.name ? [stmt.name.text] : [];
  }
  if (ts.isVariableStatement(stmt)) {
    return stmt.declarationList.declarations.map(decl => decl.name.getText(sf));
  }
  return [];
}

/**
 * Parse every top-level declaration in `src/runtime/bot-sdk.d.ts` using TypeScript's own parser so zero declarations
 * (including unindented types or ambient declarations) can ever be dropped or glued across modules.
 */
export function parseSdkDeclarations(sdk: string = BOT_SDK): ParsedSdkDeclaration[] {
  const sf = ts.createSourceFile("bot-sdk.d.ts", sdk, ts.ScriptTarget.Latest, true);
  const out: ParsedSdkDeclaration[] = [];
  for (const stmt of sf.statements) {
    if (ts.isModuleDeclaration(stmt) && stmt.body && ts.isModuleBlock(stmt.body)) {
      const rawName = ts.isStringLiteral(stmt.name) ? stmt.name.text : stmt.name.getText(sf).replace(/^["']|["']$/g, "");
      const scope: ParsedSdkDeclaration["scope"] = rawName === "@camel/ui" ? "@camel/ui" : "camel-bots";
      for (const inner of stmt.body.statements) {
        const text = inner.getFullText(sf).replace(/^\n+/, "").trimEnd();
        out.push({ scope, names: statementNames(inner, sf), text });
      }
      continue;
    }
    const text = stmt.getFullText(sf).replace(/^\n+/, "").trimEnd();
    out.push({ scope: "global", names: statementNames(stmt, sf), text });
  }
  return out;
}

/**
 * Deterministic routing of every `"camel-bots"` SDK declaration to its domain skill.
 * Any unclassified or future declaration falls back to `camel-bots/bot-core` so nothing is ever lost.
 */
const SDK_SYMBOL_SKILL: Readonly<Record<string, string>> = Object.freeze({
  // camel-bots/bot-core
  Snowflake: "camel-bots/bot-core",
  EventBase: "camel-bots/bot-core",
  CommandEvent: "camel-bots/bot-core",
  Resolved: "camel-bots/bot-core",
  ConfigValue: "camel-bots/bot-core",
  ConfigValues: "camel-bots/bot-core",
  ConfigChannelKind: "camel-bots/bot-core",
  ConfigOptionBase: "camel-bots/bot-core",
  ConfigOption: "camel-bots/bot-core",
  ConfigSchema: "camel-bots/bot-core",
  ConfigOverrides: "camel-bots/bot-core",
  ConfigChangedEvent: "camel-bots/bot-core",
  BotEvent: "camel-bots/bot-core",
  Ctx: "camel-bots/bot-core",
  Discord: "camel-bots/bot-core",
  Handler: "camel-bots/bot-core",
  Bot: "camel-bots/bot-core",
  CommandOption: "camel-bots/bot-core",
  Command: "camel-bots/bot-core",
  Manifest: "camel-bots/bot-core",
  console: "camel-bots/bot-core",

  // camel-bots/sql-storage
  SqlValue: "camel-bots/sql-storage",
  SqlRow: "camel-bots/sql-storage",
  Sql: "camel-bots/sql-storage",
  Json: "camel-bots/sql-storage",
  Kv: "camel-bots/sql-storage",

  // camel-bots/pages-ui
  PageAccess: "camel-bots/pages-ui",
  PageRights: "camel-bots/pages-ui",
  PageCall: "camel-bots/pages-ui",
  JsonSchema: "camel-bots/pages-ui",
  PageHandlerSpec: "camel-bots/pages-ui",
  BotUi: "camel-bots/pages-ui",
  PageHandler: "camel-bots/pages-ui",
  Ui: "camel-bots/pages-ui",

  // camel-bots/discord-messages-ui
  MessageEvent: "camel-bots/discord-messages-ui",
  Attachment: "camel-bots/discord-messages-ui",
  InteractionEvent: "camel-bots/discord-messages-ui",
  MessageEditedEvent: "camel-bots/discord-messages-ui",
  MessageDeletedEvent: "camel-bots/discord-messages-ui",
  Embed: "camel-bots/discord-messages-ui",
  ReceivedEmbed: "camel-bots/discord-messages-ui",
  Button: "camel-bots/discord-messages-ui",
  DmButton: "camel-bots/discord-messages-ui",
  Select: "camel-bots/discord-messages-ui",
  PickerSelect: "camel-bots/discord-messages-ui",
  Row: "camel-bots/discord-messages-ui",
  OutgoingMessage: "camel-bots/discord-messages-ui",
  ContentMessage: "camel-bots/discord-messages-ui",
  LayoutMessage: "camel-bots/discord-messages-ui",
  LayoutMedia: "camel-bots/discord-messages-ui",
  LayoutText: "camel-bots/discord-messages-ui",
  LayoutThumbnail: "camel-bots/discord-messages-ui",
  LayoutSection: "camel-bots/discord-messages-ui",
  LayoutGallery: "camel-bots/discord-messages-ui",
  LayoutFile: "camel-bots/discord-messages-ui",
  LayoutSeparator: "camel-bots/discord-messages-ui",
  LayoutContainer: "camel-bots/discord-messages-ui",
  LayoutComponent: "camel-bots/discord-messages-ui",
  Message: "camel-bots/discord-messages-ui",
  DiscordMessages: "camel-bots/discord-messages-ui",
  PinnedMessage: "camel-bots/discord-messages-ui",
  StickerFormat: "camel-bots/discord-messages-ui",
  MessageSticker: "camel-bots/discord-messages-ui",
  Modal: "camel-bots/discord-messages-ui",
  ModalFieldBase: "camel-bots/discord-messages-ui",
  ModalOption: "camel-bots/discord-messages-ui",
  ModalSelectOption: "camel-bots/discord-messages-ui",
  ModalField: "camel-bots/discord-messages-ui",

  // camel-bots/discord-channels-threads
  ChannelKind: "camel-bots/discord-channels-threads",
  DiscordChannels: "camel-bots/discord-channels-threads",
  ChannelPermission: "camel-bots/discord-channels-threads",
  ChannelPermissions: "camel-bots/discord-channels-threads",
  ThreadOptions: "camel-bots/discord-channels-threads",
  ChannelInfo: "camel-bots/discord-channels-threads",
  ChannelEdit: "camel-bots/discord-channels-threads",
  ChannelOptions: "camel-bots/discord-channels-threads",
  FetchedMessage: "camel-bots/discord-channels-threads",
  ServerCommand: "camel-bots/discord-channels-threads",

  // camel-bots/discord-moderation
  ReactionEvent: "camel-bots/discord-moderation",
  AuthorizedEvent: "camel-bots/discord-moderation",
  MemberEvent: "camel-bots/discord-moderation",
  MemberPresence: "camel-bots/discord-moderation",
  PresenceEvent: "camel-bots/discord-moderation",
  VoiceEvent: "camel-bots/discord-moderation",
  BoostEvent: "camel-bots/discord-moderation",
  AuditAction: "camel-bots/discord-moderation",
  AuditEntry: "camel-bots/discord-moderation",
  AuditEvent: "camel-bots/discord-moderation",
  ServerInfo: "camel-bots/discord-moderation",
  Invite: "camel-bots/discord-moderation",
  DiscordMembers: "camel-bots/discord-moderation",
  DiscordServers: "camel-bots/discord-moderation",
  ModerationOptions: "camel-bots/discord-moderation",
  RolePermission: "camel-bots/discord-moderation",
  CommandPermission: "camel-bots/discord-moderation",
  RoleOptions: "camel-bots/discord-moderation",
  GuildRole: "camel-bots/discord-moderation",
  GuildMember: "camel-bots/discord-moderation",
  ServerTag: "camel-bots/discord-moderation",
  ServerEmoji: "camel-bots/discord-moderation",
  ServerSticker: "camel-bots/discord-moderation",
  ExpressionImage: "camel-bots/discord-moderation",
  ScheduledEvent: "camel-bots/discord-moderation",
  ScheduledEventOptions: "camel-bots/discord-moderation",

  // camel-bots/ai-and-agents
  Transcript: "camel-bots/ai-and-agents",
  AgentEvent: "camel-bots/ai-and-agents",
  ToolCall: "camel-bots/ai-and-agents",
  AiRequest: "camel-bots/ai-and-agents",
  NoulQuestion: "camel-bots/ai-and-agents",
  ChoiceQuestion: "camel-bots/ai-and-agents",
  ScoreQuestion: "camel-bots/ai-and-agents",
  DecisionQuestion: "camel-bots/ai-and-agents",
  Questions: "camel-bots/ai-and-agents",
  DecisionState: "camel-bots/ai-and-agents",
  DecisionAnswer: "camel-bots/ai-and-agents",
  DecisionAnswers: "camel-bots/ai-and-agents",
  DecisionResult: "camel-bots/ai-and-agents",
  AgentSendOptions: "camel-bots/ai-and-agents",
  Agent: "camel-bots/ai-and-agents",
  Tool: "camel-bots/ai-and-agents",
  Tools: "camel-bots/ai-and-agents",
  AgentConfig: "camel-bots/ai-and-agents",

  // camel-bots/voice
  SpeechEvent: "camel-bots/voice",
  VoiceRecording: "camel-bots/voice",
  RecordingFile: "camel-bots/voice",
  RecordingEvent: "camel-bots/voice",
  VoiceCharacter: "camel-bots/voice",
  VoiceJoinOptions: "camel-bots/voice",
  VoiceOutput: "camel-bots/voice",
  VoiceAudio: "camel-bots/voice",
  VoiceCall: "camel-bots/voice",
  Voice: "camel-bots/voice",

  // camel-bots/schedules-feeds-webhooks
  WebhookEvent: "camel-bots/schedules-feeds-webhooks",
  WebhookApi: "camel-bots/schedules-feeds-webhooks",
  WebhookCrypto: "camel-bots/schedules-feeds-webhooks",
  ScheduleEvent: "camel-bots/schedules-feeds-webhooks",
  Feeds: "camel-bots/schedules-feeds-webhooks",
  FeedSubscription: "camel-bots/schedules-feeds-webhooks",
  FeedItem: "camel-bots/schedules-feeds-webhooks",
  FeedEvent: "camel-bots/schedules-feeds-webhooks",

  // camel-bots/integrations
  FetchResponse: "camel-bots/integrations",
  Secrets: "camel-bots/integrations",
  Games: "camel-bots/integrations",
  GameStatus: "camel-bots/integrations",
  ErlcEvent: "camel-bots/integrations",
  ErlcEntry: "camel-bots/integrations",
  ErlcPlayerRef: "camel-bots/integrations",
  Roblox: "camel-bots/integrations",
  ErlcServer: "camel-bots/integrations",
  RobloxUser: "camel-bots/integrations",
  RobloxRole: "camel-bots/integrations",
  RobloxMembership: "camel-bots/integrations",
  RobloxGroup: "camel-bots/integrations",
  RobloxGame: "camel-bots/integrations",
  RobloxLink: "camel-bots/integrations",
  RankChange: "camel-bots/integrations",
  Twitch: "camel-bots/integrations",
  TwitchChannel: "camel-bots/integrations",
  TwitchStream: "camel-bots/integrations",

  // camel-bots/images-and-svg
  BotFile: "camel-bots/images-and-svg",
  FetchedFile: "camel-bots/images-and-svg",
  FileInfo: "camel-bots/images-and-svg",
  Image: "camel-bots/images-and-svg",
  ImageRequest: "camel-bots/images-and-svg",
  RenderSvgOptions: "camel-bots/images-and-svg",
  EncodePngInput: "camel-bots/images-and-svg",
});

function skillForDeclaration(decl: ParsedSdkDeclaration): string {
  if (decl.scope === "@camel/ui") return "camel-bots/pages-ui";
  for (const name of decl.names) {
    const mapped = SDK_SYMBOL_SKILL[name];
    if (mapped) return mapped;
  }
  return "camel-bots/bot-core";
}

function renderSdkSlice(slug: string, decls: readonly ParsedSdkDeclaration[]): string | undefined {
  if (!decls.length) return undefined;
  const camelBots = decls.filter(d => d.scope === "camel-bots");
  const globals = decls.filter(d => d.scope === "global");
  const camelUi = decls.filter(d => d.scope === "@camel/ui");
  const chunks: string[] = [
    `// Generated from src/runtime/bot-sdk.d.ts for skill "${slug}".`,
  ];
  if (camelBots.length) {
    chunks.push(`declare module "camel-bots" {\n${camelBots.map(d => d.text).join("\n\n")}\n}`);
  }
  if (globals.length) {
    chunks.push(globals.map(d => d.text).join("\n\n"));
  }
  if (camelUi.length) {
    chunks.push(`declare module "@camel/ui" {\n${camelUi.map(d => d.text).join("\n\n")}\n}`);
  }
  return `${chunks.join("\n\n")}\n`;
}

function yamlString(value: string): string {
  return JSON.stringify(value);
}

function formatFrontmatter(meta: { name: string; description: string; tags: readonly string[] }): string {
  return [
    "---",
    `name: ${yamlString(meta.name)}`,
    `description: ${yamlString(meta.description)}`,
    "tags:",
    ...meta.tags.map(tag => `  - ${tag}`),
    "---",
  ].join("\n");
}

/** Combine guide topics into clean markdown sections, merging duplicate `## Heading` blocks without losing bullets. */
function combineGuideTopics(topics: readonly GuideTopic[], extraSections: readonly string[] = []): string {
  const orderedHeadings: string[] = [];
  const byHeading = new Map<string, string[]>();

  const ingest = (markdown: string) => {
    const body = markdown.replace(/^# [^\n]+\n+/, "").trim();
    const parts = body.split(/^(?=## )/m).filter(part => part.trim());
    for (const part of parts) {
      if (!part.startsWith("## ")) {
        const key = "__intro__";
        if (!byHeading.has(key)) { orderedHeadings.push(key); byHeading.set(key, []); }
        byHeading.get(key)!.push(part.trim());
        continue;
      }
      const nl = part.indexOf("\n");
      const heading = (nl >= 0 ? part.slice(3, nl) : part.slice(3)).trim();
      const content = (nl >= 0 ? part.slice(nl + 1) : "").trim();
      if (!byHeading.has(heading)) { orderedHeadings.push(heading); byHeading.set(heading, []); }
      const existing = byHeading.get(heading)!;
      if (content && !existing.includes(content)) existing.push(content);
    }
  };

  for (const topic of topics) ingest(GUIDES[topic]);
  for (const extra of extraSections) ingest(extra);

  const rendered: string[] = [];
  for (const heading of orderedHeadings) {
    const blocks = byHeading.get(heading)!;
    if (heading === "__intro__") {
      rendered.push(blocks.join("\n\n"));
      continue;
    }
    // Deduplicate exact repeated top-level bullets when merging sections like `## Settings` or `## ctx`.
    const seenBullets = new Set<string>();
    const dedupedBlocks = blocks.map(block => {
      const lines = block.split("\n");
      const out: string[] = [];
      let cur: string[] | null = null;
      const flush = () => {
        if (!cur) return;
        const text = cur.join("\n").trimEnd();
        if (!seenBullets.has(text)) {
          seenBullets.add(text);
          out.push(text);
        }
        cur = null;
      };
      for (const line of lines) {
        if (line.startsWith("- ")) {
          flush();
          cur = [line];
        } else if (cur && (/^\s/.test(line) || !line.trim())) {
          cur.push(line);
        } else {
          flush();
          out.push(line);
        }
      }
      flush();
      return out.join("\n").trim();
    }).filter(Boolean);
    rendered.push(`## ${heading}\n\n${dedupedBlocks.join("\n\n")}`);
  }
  return rendered.join("\n\n");
}

/**
 * Tighten generated SKILL.md markdown without dropping facts or breaking fenced code blocks:
 * - Unwraps hard-wrapped prose lines inside bullets/paragraphs into single lines
 * - Updates legacy `read_guide` / `read_sdk_reference` references to `<skills>` / `references/sdk.d.ts`
 * - Drops redundant self-referential guide cross-pointers
 */
function tightenSkillMarkdown(markdown: string): string {
  const lines = markdown.split("\n");
  const out: string[] = [];
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^```/.test(line.trimStart())) {
      inFence = !inFence;
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    const trimmed = line.trim();
    if (!trimmed) {
      if (out.length && out[out.length - 1] !== "") out.push("");
      continue;
    }
    const isHeading = /^#{1,6}\s/.test(trimmed);
    const isBullet = /^-\s/.test(trimmed);
    const isQuote = /^>\s/.test(trimmed);
    const prev = out.length ? out[out.length - 1]! : "";
    const prevIsJoinable = prev !== "" && !/^#{1,6}\s/.test(prev) && !/^```/.test(prev) && !/^>\s/.test(prev);
    if (!isHeading && !isBullet && !isQuote && prevIsJoinable) {
      out[out.length - 1] = `${prev} ${trimmed}`;
    } else {
      out.push(trimmed);
    }
  }
  return out
    .join("\n")
    .replaceAll("`read_sdk_reference`", "`references/sdk.d.ts`")
    .replace(/`read_guide`\s+([a-z-]+)/g, "`read_skill` ($1)")
    .replace(/\bread_guide\s+([a-z-]+)/g, "`read_skill` ($1)")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function buildImagesAndSvgGuide(): string {
  return [
    [
      "- **Cards, charts, badges**: `ctx.images.renderSvg(svg, { width?, height?, background?, name? })`, free; `ctx.images.encodePng({ width, height, rgba })` for pixel art. Never hand-write PNG encoders or pixel loops. `ctx.images.generate` is AI art, billed.",
      "- **Limits**: 256 KiB of SVG (64 KiB of `<style>`, text only), 2048×2048 px, 8 MiB PNG; 16 renders an event, one at a time; 256 `<use>` (10,000 elements copied at most); no `<image>` in `<use>` copies, patterns, masks or symbols; no nested patterns, masks or clip paths; no `<marker>`, `<tref>`, `<!DOCTYPE`/`<!ENTITY`.",
      "- **Files**: `ctx.files.read(file)` (8 MiB), `ctx.files.info(file)` (type, size, width, height).",
    ].join("\n"),
    "## Picture cards (welcome, rank, ID cards)",
    [
      "- Text from people goes in `<textbox x y width height font-size=\"40\" align=\"middle\" fill=\"#fff\">…</textbox>` (`align` start/middle/end, `valign` top/middle/bottom): it shrinks long names and draws mixed scripts. A one-line field: a box one line tall. `font-size` on the textbox, not on `<tspan>`s; never `direction` or `unicode-bidi`.",
      "- XML-escape every value from people:",
      "  ```ts",
      "  const esc = (s: string) => s.replace(/&/g, \"&amp;\").replace(/</g, \"&lt;\")",
      "    .replace(/>/g, \"&gt;\").replace(/\"/g, \"&quot;\").replace(/'/g, \"&apos;\");",
      "  ```",
      "- `<image href>` takes `asset:NAME` (a saved image), a `pic_` id (a picture setting) or `event.user.avatar` as it is. A card: 16 different pictures, its `data:` ones too; what the references load is 4 MB and 4,194,304 pixels at most (each placement counts). An event: 16 different avatar links, new ones within `ctx.fetch`'s 60 a minute.",
      "- A card that draws a `pic_` can only be posted in that server or DMed to its members, and code can't read its bytes until it's posted: then it's an ordinary message.",
      "- ID cards are roleplay: never a real government ID's look, Discord notices or badges.",
      "- Round avatar: `<clipPath id=\"a\"><circle cx=\"100\" cy=\"100\" r=\"80\"/></clipPath>`, `clip-path=\"url(#a)\"` on its `<image>`.",
      "- camel-builder: `save_image_asset` the template (an existing name changes the live bot at once), `view_image` it, and put its size and each field's x, y, width, height, align and font-size (an avatar's cx, cy, r) in the `work_on_bot` brief. After its answer, `preview`, `view_image` the card and send fixes.",
      "- The bot's manager: draw the template at the brief's size (set width and height on its `<image>`), each field in its box. No boxes in the brief: ask for them, don't guess.",
      "- Devanagari (Hindi) draws as `?` for now: leave a name mostly in U+0900–U+097F off the card and put it in the message text.",
    ].join("\n"),
  ].join("\n\n");
}

interface SkillSpec {
  readonly slug: string;
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly tags: readonly string[];
  readonly topics: readonly GuideTopic[];
  readonly extraSections?: () => readonly string[];
}

const SKILL_SPECS: readonly SkillSpec[] = [
  {
    slug: "camel-bots/bot-core",
    name: "Camel Bots Core SDK & Module Structure",
    title: "Bot Core: Module Structure, Manifest, Config & Lifecycle",
    description: "Use before writing or editing bot.ts: module layout, Manifest, Bot handlers, Ctx overview, slash commands, manifest.config, user installs, and runtime limits.",
    tags: ["camel-bots", "code", "core"],
    topics: ["module"],
  },
  {
    slug: "camel-bots/sql-storage",
    name: "Camel Bots SQLite, KV & Per-Server Storage",
    title: "SQL, KV, Migrations & Per-Server Storage",
    description: "Use before using ctx.sql, ctx.kv, ctx.shared, manifest.migrations, storage: \"server\", or manifest.config persistence and transaction rules.",
    tags: ["camel-bots", "code", "storage"],
    topics: ["server-data", "storage"],
  },
  {
    slug: "camel-bots/pages-ui",
    name: "Camel Bots Web Pages & @camel/ui",
    title: "Bot Web Pages, Dashboards & Page Forms",
    description: "Use before building or editing ui/*.tsx web dashboard pages, ui.data/ui.methods handlers, forms, switches, tables, charts, windows, or @camel/ui components.",
    tags: ["camel-bots", "code", "pages", "ui"],
    topics: ["pages", "pages-forms"],
  },
  {
    slug: "camel-bots/discord-messages-ui",
    name: "Camel Bots Discord Messages, Layouts & Interactions",
    title: "Discord Messages, Layouts, Buttons, Selects, Modals & DMs",
    description: "Use before writing message handlers, rich replies, layouts, embeds, buttons, selects, modals, role pings, DM chat, or owner DMs.",
    tags: ["camel-bots", "code", "discord"],
    topics: ["messages", "replies"],
  },
  {
    slug: "camel-bots/discord-channels-threads",
    name: "Camel Bots Channels, Threads, Tickets & History",
    title: "Channels, Threads, Tickets, History & Server Commands",
    description: "Use before creating or editing channels, private threads, ticket systems, message history, pins, or dashboard-managed server commands and forms.",
    tags: ["camel-bots", "code", "discord"],
    topics: ["channels"],
  },
  {
    slug: "camel-bots/discord-moderation",
    name: "Camel Bots Moderation, Roles, Members & Audit Log",
    title: "Moderation, Roles, Reactions, Members, Boosts, Invites & Audit Log",
    description: "Use before building kicks, bans, timeouts, roles, reactions, member/presence tracking, boosts, invites, audit logs, or own-app server joins.",
    tags: ["camel-bots", "code", "discord", "moderation"],
    topics: ["moderation", "join-servers"],
  },
  {
    slug: "camel-bots/ai-and-agents",
    name: "Camel Bots AI, ctx.decide & Agents",
    title: "ctx.ai, ctx.decide, ctx.transcribe & Conversational Agents",
    description: "Use before using ctx.ai, ctx.decide moderation/classification/routing, ctx.transcribe, or multi-turn ctx.agent conversations and bot tools.",
    tags: ["camel-bots", "code", "ai", "agents"],
    topics: ["ai", "agents"],
  },
  {
    slug: "camel-bots/voice",
    name: "Camel Bots Voice Calls, Characters & Audio",
    title: "Voice Calls, Realtime Characters, Transcripts, Recording & Audio",
    description: "Use before building or changing any voice bot: listen, speak, autoJoin, voiceCharacter/search_voices, speech transcripts, recording, or playAudio.",
    tags: ["camel-bots", "code", "voice"],
    topics: ["voice", "voice-character", "voice-bots"],
  },
  {
    slug: "camel-bots/schedules-feeds-webhooks",
    name: "Camel Bots Schedules, Feeds & Inbound Webhooks",
    title: "Schedules, Alarms, Digests, RSS/Atom Feeds & Inbound Webhooks",
    description: "Use before scheduling recurring jobs or one-shot alarms, building digests, subscribing to RSS/Atom/YouTube feeds, or verifying inbound webhooks.",
    tags: ["camel-bots", "code", "automation"],
    topics: ["schedules", "feeds", "webhooks"],
  },
  {
    slug: "camel-bots/integrations",
    name: "Camel Bots External Integrations (Roblox, Twitch, Games, Secrets)",
    title: "Roblox, ER:LC, Twitch, Game Servers, ctx.fetch & Secrets",
    description: "Use before integrating Roblox/ER:LC, Twitch go-live alerts, Minecraft/Source/FiveM game server queries, ctx.fetch, or ctx.secrets API keys.",
    tags: ["camel-bots", "code", "integrations"],
    topics: ["games", "roblox", "twitch"],
    extraSections: () => {
      const outside = sectionsOf(guideDoc("guides.md")).get("Outside APIs and their keys");
      return outside ? [`## Outside APIs and their keys\n\n${outside}`] : [];
    },
  },
  {
    slug: "camel-bots/images-and-svg",
    name: "Camel Bots Images, SVG Rendering & PNG Encoding",
    title: "Images, renderSvg, encodePng & Binary Files",
    description: "Use before making cards, banners, charts, pixel art or AI images, or reading attachments, with ctx.images and ctx.files.",
    tags: ["camel-bots", "code", "images"],
    topics: [],
    extraSections: () => [buildImagesAndSvgGuide()],
  },
  {
    slug: "camel-bots/drafts-templates",
    name: "Camel Bots Drafts, Previews, Templates & Limits",
    title: "Draft Workflow, Previews, Modular Templates & Platform Limits",
    description: "Use before checking/previewing drafts, modifying composed template bots (lib/ modules), or checking camel-bots and Discord platform limits.",
    tags: ["camel-bots", "code", "workflow"],
    topics: ["drafts", "templates", "limits"],
  },
  {
    slug: "camel-bots/builder-chat",
    name: "Camel Builder Conversation, Settings, Installs & Releases",
    title: "Chat-Builder Workflow: Conversation, Settings, Installs, Own Apps & Releases",
    description: "Use for camel-builder chat rules: bot selection, DMs with camelBot, multi-bot delegation, settings, installs, own Discord apps, pictures, releases, and bug reports.",
    tags: ["camel-bots", "builder"],
    topics: ["conversation", "settings", "installs", "own-apps", "pictures", "releases", "problems"],
  },
];

/** All code-authoring skill slugs (attached to `bot-manager` and v2 worker agents; excludes `builder-chat`). */
export const CODE_SKILL_SLUGS: readonly string[] = Object.freeze(
  SKILL_SPECS.filter(spec => spec.slug !== "camel-bots/builder-chat").map(spec => spec.slug),
);

/** Skill slugs attached to `camel-builder` v2 orchestration agents. */
export const BUILDER_SKILL_SLUGS: readonly string[] = Object.freeze([
  "camel-bots/builder-chat",
  "camel-bots/drafts-templates",
  "camel-bots/bot-core",
  "camel-bots/pages-ui",
  "camel-bots/sql-storage",
  "camel-bots/voice",
  "camel-bots/integrations",
  "camel-bots/ai-and-agents",
  "camel-bots/images-and-svg",
]);

export interface BuildSkillsOptions {
  /** Whether template guidance lines are kept (default `true`). */
  templates?: boolean;
  /** Optional transform for `builder-chat` markdown (e.g. paid-credits made-with switch copy). */
  transformBuilderChat?: (markdown: string) => string;
  /** Override SDK source (defaults to `BOT_SDK`). */
  sdk?: string;
}

let defaultSdkDeclarations: readonly ParsedSdkDeclaration[] | undefined;

/**
 * Generate the full set of camel-bots CamelRun v2 skill packages directly from `docs/` and `src/runtime/bot-sdk.d.ts`.
 * Every top-level declaration in `bot-sdk.d.ts` and every guide topic in `TOPICS` is guaranteed to be included.
 */
export function buildCamelBotSkills(options: BuildSkillsOptions = {}): SkillPackage[] {
  const templates = options.templates !== false;
  const declarations = options.sdk === undefined
    ? (defaultSdkDeclarations ??= parseSdkDeclarations())
    : parseSdkDeclarations(options.sdk);
  const declsBySkill = new Map<string, ParsedSdkDeclaration[]>();
  for (const decl of declarations) {
    const slug = skillForDeclaration(decl);
    const list = declsBySkill.get(slug);
    if (list) list.push(decl);
    else declsBySkill.set(slug, [decl]);
  }

  return SKILL_SPECS.map(spec => {
    const sdkSlice = renderSdkSlice(spec.slug, declsBySkill.get(spec.slug) ?? []);
    const topics = templates ? spec.topics : spec.topics.filter(t => t !== "templates");
    let body = combineGuideTopics(topics, spec.extraSections?.() ?? []);
    if (!templates) body = withoutTemplates(body);
    if (spec.slug === "camel-bots/voice") {
      // `## Moderation, roles, reactions and members` only contributed a brief voice summary bullet already covered in `## Talking in voice` + `## Voice characters`.
      body = body.replace(/\n*## Moderation, roles, reactions and members\n\n- Voice:[\s\S]*?(?=\n## |$)/, "");
    }
    if (spec.slug === "camel-bots/drafts-templates") {
      // `## How you work` repeats system-prompt workflow & `/bot` rules; merge the `Previews change nothing` note into `## Previews`.
      body = body
        .replace(/^## How you work\n[\s\S]*?(?=^## )/m, "")
        .replace(/\n*## Moderation, roles, reactions and members\n\n/, "\n");
    }
    if (spec.slug === "camel-bots/builder-chat") {
      // System prompt already covers `Which bot`, `Build first, ask little`, `Several bots at once`, and `Releases wait for the person's click` core rules.
      body = body
        .replace(/^## Which bot\n[\s\S]*?(?=^## )/m, "")
        .replace(/^## Build first, ask little\n[\s\S]*?(?=^## )/m, "")
        .replace(/^## Several bots at once\n[\s\S]*?(?=^## )/m, "");
    }
    if (spec.slug === "camel-bots/integrations") {
      // `## ctx` only contributed 2 one-line pointers to `## Roblox` and `## Twitch alerts` right below.
      body = body.replace(/\n*## ctx\n[\s\S]*?(?=\n## |$)/, "");
    }
    if (spec.slug === "camel-bots/ai-and-agents") {
      // `## ctx` repeats `ctx.decide` and `renderSvg` rules already in `## Deciding with ctx.decide` and `images-and-svg`.
      body = body.replace(/^## ctx\n[\s\S]*?(?=^## )/m, "## AI Budget\n\n- `ctx.ai`, `ctx.transcribe`, `ctx.images.generate` bill AI budget (previews use builder budget); `renderSvg`/`encodePng` are free (`images-and-svg`). Voice messages have `content: \"\"` + `voice` attachment.\n\n");
    }
    if (spec.slug === "camel-bots/sql-storage") {
      // `## The API` intro repeats `Storage calls` + `Per-server data`, and `messageEvents` belongs in `discord-messages-ui`.
      body = body
        .replace(/\n*## The API\n[\s\S]*?(?=\n## |$)/, "\n\n## API & Context\n\n- Pass values in `?` params, not SQL text; `await` each call sequentially. `ctx.commandPrefix`: bot name on shared app (`\"mochi\"`), `\"\"` on own app.\n")
        .replace(/^- Messages reach a bot only with a `message` handler\.[\s\S]*?(?=\n- |\n\n|$)/m, "");
    }
    if (spec.slug === "camel-bots/discord-messages-ui") {
      // `forOtherBot` is already in `## Messages`; drop the duplicate extra section heading.
      body = body.replace(/\n*## How events and your writes fit together\n[\s\S]*?(?=\n## |$)/, "");
    }
    if (spec.slug === "camel-bots/schedules-feeds-webhooks") {
      // Merge the single `ctx.schedule.at` bullet into `## Schedules and alarms` without an extra `## ctx` heading.
      body = body.replace(/^## ctx\n\n/, "").replace(/\n\n## Schedules and alarms\n\n/, "\n");
      body = `## Schedules and alarms\n\n${body}`;
    }
    if (spec.slug === "camel-bots/builder-chat" && options.transformBuilderChat) {
      body = options.transformBuilderChat(body);
    }
    body = tightenSkillMarkdown(body);
    const refNote = sdkSlice
      ? "\n\n> SDK types: `references/sdk.d.ts` (read with `read_skill`).\n"
      : "\n";
    const markdown = `${formatFrontmatter(spec)}\n\n# ${spec.title}${refNote}\n${body.trim()}\n`;
    return {
      slug: spec.slug,
      name: spec.name,
      description: spec.description,
      tags: spec.tags,
      markdown,
      ...(sdkSlice ? { files: { "references/sdk.d.ts": sdkSlice } } : {}),
      topics: spec.topics,
    };
  });
}

/** Cached default skill catalog generated once from `docs/` + `src/runtime/bot-sdk.d.ts`. */
export const CAMEL_BOT_SKILLS: readonly SkillPackage[] = Object.freeze(buildCamelBotSkills());

/** Deterministic SHA-256 content hash of a skill package (markdown + sorted auxiliary files + metadata). */
export function skillContentHash(skill: Pick<SkillPackage, "name" | "description" | "tags" | "markdown" | "files">): string {
  const sortedFiles = skill.files
    ? Object.fromEntries(Object.entries(skill.files).sort(([a], [b]) => a.localeCompare(b)))
    : {};
  const payload = JSON.stringify({
    name: skill.name,
    description: skill.description,
    tags: [...skill.tags],
    markdown: skill.markdown,
    files: sortedFiles,
  });
  return createHash("sha256").update(payload).digest("hex");
}

/** Identifies the exact catalog written by a sync. */
export function skillCatalogHash(skills: readonly SkillPackage[]): string {
  return createHash("sha256").update(JSON.stringify(skills.map(skill => [skill.slug, skillContentHash(skill)]))).digest("hex");
}

export type SkillSyncCacheEntry = { localHash: string; remoteHash: string };

/**
 * In-process memory of `(client -> slug -> { localHash, remoteHash })` so repeated syncs stay idempotent
 * even if CamelRun computes `contentHash` with a different canonical serialization than `skillContentHash`.
 */
const syncedHashes = new WeakMap<CamelRunSkillsClient, Map<string, SkillSyncCacheEntry>>();

export interface SyncSkillsOptions {
  /** Prefix to list & prune stale skills under (defaults to `"camel-bots/"`). */
  prefix?: string;
  /** Explicit skills to sync (defaults to `CAMEL_BOT_SKILLS`). */
  skills?: readonly SkillPackage[];
  /** Hash pairs remembered by slug from earlier syncs (defaults to the client's in-process cache). */
  cache?: Map<string, SkillSyncCacheEntry>;
  /** Abort signal for all HTTP calls. */
  signal?: AbortSignal;
  /** Emit structured JSON logs (`camelrun_skills_synced` / `camelrun_skills_sync_failed`). Defaults to `true`. */
  log?: boolean;
  /** When true, catch and log errors instead of rejecting (used for non-fatal node startup). */
  nonFatal?: boolean;
}

export interface SyncSkillsResult {
  ok: boolean;
  total: number;
  upserted: string[];
  unchanged: string[];
  deleted: string[];
  error?: string;
}

/**
 * Idempotently synchronize `camel-bots/*` skills to CamelRun v2:
 * - Lists remote skills under `prefix` (`GET /v2/skills?prefix=...`)
 * - Upserts only missing or changed skills (`PUT /v2/skills/:slug`)
 * - Prunes obsolete skills under `prefix` no longer in the catalog (`DELETE /v2/skills/:slug`)
 */
export async function syncCamelRunSkills(
  client: CamelRunSkillsClient,
  options: SyncSkillsOptions = {},
): Promise<SyncSkillsResult> {
  const prefix = options.prefix ?? CAMEL_BOTS_SKILL_PREFIX;
  const catalog = options.skills ?? CAMEL_BOT_SKILLS;
  const shouldLog = options.log !== false;
  const upserted: string[] = [];
  const unchanged: string[] = [];
  const deleted: string[] = [];

  try {
    const remoteList = await client.listSkills(prefix, options.signal);
    const remoteBySlug = new Map<string, CamelRunSkillSummary>(remoteList.map(item => [item.slug, item]));
    let cache = options.cache ?? syncedHashes.get(client);
    if (!cache) {
      cache = new Map();
      syncedHashes.set(client, cache);
    }

    const desiredSlugs = new Set<string>();
    for (const skill of catalog) {
      desiredSlugs.add(skill.slug);
      const localHash = skillContentHash(skill);
      const remote = remoteBySlug.get(skill.slug);
      const cached = cache.get(skill.slug);
      const matchesRemote = Boolean(
        remote?.contentHash
        && (
          remote.contentHash === localHash
          || (cached && cached.localHash === localHash && cached.remoteHash === remote.contentHash)
        ),
      );
      if (matchesRemote) {
        unchanged.push(skill.slug);
        continue;
      }
      const res = await client.upsertSkill(skill.slug, {
        name: skill.name,
        description: skill.description,
        tags: [...skill.tags],
        markdown: skill.markdown,
        ...(skill.files ? { files: { ...skill.files } } : {}),
      }, options.signal);
      cache.set(skill.slug, { localHash, remoteHash: res.contentHash ?? localHash });
      upserted.push(skill.slug);
    }

    for (const remote of remoteList) {
      if (!remote.slug.startsWith(prefix) || desiredSlugs.has(remote.slug)) continue;
      await client.deleteSkill(remote.slug, options.signal);
      cache.delete(remote.slug);
      deleted.push(remote.slug);
    }

    if (shouldLog) {
      console.log(JSON.stringify({
        type: "camelrun_skills_synced",
        prefix,
        total: catalog.length,
        upserted: upserted.length,
        unchanged: unchanged.length,
        deleted: deleted.length,
      }));
    }
    return { ok: true, total: catalog.length, upserted, unchanged, deleted };
  } catch (error) {
    const message = (error as Error).message ?? String(error);
    if (shouldLog) {
      console.error(JSON.stringify({
        type: "camelrun_skills_sync_failed",
        prefix,
        error: message,
      }));
    }
    if (options.nonFatal) {
      return { ok: false, total: catalog.length, upserted, unchanged, deleted, error: message };
    }
    throw error;
  }
}

/** Sanity check helper used by tests to assert 100% `TOPICS` coverage. */
export function coveredGuideTopics(skills: readonly SkillPackage[] = CAMEL_BOT_SKILLS): Set<GuideTopic> {
  const covered = new Set<GuideTopic>();
  for (const skill of skills) {
    for (const topic of skill.topics) {
      if (Object.hasOwn(TOPICS, topic)) covered.add(topic);
    }
  }
  return covered;
}
