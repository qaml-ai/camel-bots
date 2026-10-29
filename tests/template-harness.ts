// Checking and running bots made from templates (templates/README.md), for tests/templates.test.ts and every module's
// own tests. `checkBot` does what camel-builder's `check` does (the real bundle, typecheck in a worker under its limits,
// and draft-lint), timed. `TemplateRig` runs events through the real runtime the way a preview does: v8-exec, Discord
// as the preview's RecordingDiscordHost (messages checked as live checks them, nothing sent), and the bot's database
// as live keeps it (src/storage/local-db.ts: the SQL guard, an event's writes kept only when it succeeds). Ada owns
// both test servers, as the person owns a preview's: her commands pass any `requires`, Bo's and Cy's need permissions
// given. templates/README.md ("Testing a module") says how to use it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintDraft } from "../src/api/draft-lint.ts";
import { RecordingDiscordHost, type PreviewAction } from "../src/app/preview.ts";
import { commandCharacters, commandPath, COMMAND_LIMITS, COMMAND_PERMISSION_BITS, deniedCommand, findCommand } from "../src/discord/commands.ts";
import { Builds, BundleError, bundleBot, runEvent, V8Exec, type CodeExecutor } from "../src/runtime/index.ts";
import { BUNDLE_LIMITS } from "../src/runtime/build.ts";
import { DEFAULT_LIMITS, LocalDatabase } from "../src/storage/local-db.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { AgentSendOptions, BotEvent, BotHost, BotManifest, BotVersion, CommandPermission, DecisionItem, EventOutcome, FetchedMessage, FetchOptions, HandlerName, Json, SqlRow, SqlValue } from "../src/types.ts";

export const BOT = "btemplatetest0001";
/** Snowflake-shaped ids: two servers, their channels, three people. */
export const IDS = {
  guildA: "100000000000000001", guildB: "100000000000000002",
  general: "200000000000000001", levels: "200000000000000002", spam: "200000000000000003", otherGeneral: "200000000000000011",
  ada: "300000000000000001", bo: "300000000000000002", cy: "300000000000000003",
  roleA: "400000000000000001", roleB: "400000000000000002", roleC: "400000000000000003",
  /** A voice channel in guild A. */
  lounge: "200000000000000021",
} as const;
/** Who owns the test servers (getServer's owner, and every command's permissions): Ada, the person, as in a preview. */
export const OWNER = IDS.ada;
const NAMES: Record<string, string> = { [IDS.ada]: "Ada", [IDS.bo]: "Bo", [IDS.cy]: "Cy" };

/**
 * What a bot's bundled script may weigh (src/runtime/build.ts's 1 MB, unminified), and the share core and each module
 * may take of it. Core whole (every helper kept) is 100 KB at most. A module's own code (measured with every core
 * helper kept on both sides) aims for its tier in docs/templates/seams.md, which follows how common its kind is (tier 1
 * 90 KB, tier 2 60 KB, tier 3 45 KB): `target`. Every must-have is built, so its ceiling is 135 KB for any module and
 * 210 KB for moderation, the flagship (`module`); trivia's question bank is data on top. What binds is the commonest
 * all-in-one (ALL_IN_ONE), which must leave 64 KB for the bot's own code (`ownCode`). Parsing is cheap (about 1.5 ms of
 * CPU per 100 KB): size is the limit, not time.
 */
const KB = 1024;
const TIER = { 1: 90 * KB, 2: 60 * KB, 3: 45 * KB } as const;
const TIERS: Record<string, keyof typeof TIER> = {
  moderation: 1, welcome: 1, leveling: 1, tickets: 1, character: 1, roblox: 1, helpdesk: 1,
  verification: 2, economy: 2, trivia: 2, voice: 2, announce: 2, events: 2,
};
/** Data a module ships beside its code (trivia's question bank), allowed on top of its ceiling. */
const DATA: Record<string, number> = { trivia: 90 * KB };
/** The flagship: moderation, a quarter of all published bots, built to the fullest spec (2026-10-29). */
const FLAGSHIP: Record<string, number> = { moderation: 210 * KB };
export const BUNDLE_BUDGET = {
  limit: BUNDLE_LIMITS.scriptBytes, core: 100 * KB, ownCode: 64 * KB,
  /** The most a module's own code may weigh: every must-have is built. */
  module: (id: string) => (FLAGSHIP[id] ?? 135 * KB) + (DATA[id] ?? 0),
  /** What it aims for: its tier, which critics hold it to when they look for code that's overbuilt. */
  target: (id: string) => FLAGSHIP[id] ?? TIER[TIERS[id] ?? 3],
} as const;
/** The commonest all-in-one: what most community bots combine (those of them built so far are checked together). */
export const ALL_IN_ONE = ["moderation", "welcome", "leveling", "tickets", "verification", "economy", "giveaways", "character"] as const;

/** A composed bot's bundled script, in bytes, and its share of the limit: for budgets and the all-in-one combos. */
export async function bundleSize(from: string[] | Record<string, string>, pool: CodeExecutor): Promise<{ bytes: number; share: number }> {
  const files = Array.isArray(from) ? (await assembleTemplate(from)).files : from;
  const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
  const { script } = await bundleBot(code, "bot.ts", { pool });
  const bytes = Buffer.byteLength(script);
  return { bytes, share: Math.round((bytes / BUNDLE_LIMITS.scriptBytes) * 100) / 100 };
}

/** A composed manifest's command counts and characters, against Discord's limits. */
export function commandBudget(manifest: BotManifest) {
  const commands = manifest.commands ?? [];
  const groups = new Map<string, number>();
  for (const command of commands) if (command.group) groups.set(command.group, (groups.get(command.group) ?? 0) + 1);
  return {
    total: commands.length, top: commands.filter(command => !command.group).length + groups.size, groups: Object.fromEntries(groups),
    characters: commandCharacters(commands), limits: { total: COMMAND_LIMITS.total, top: COMMAND_LIMITS.entries, perGroup: COMMAND_LIMITS.perGroup, characters: 8000 },
  };
}

export interface Checked {
  ok: boolean;
  problems: string[];
  warnings: string[];
  manifest?: BotManifest;
  handlers?: HandlerName[];
  script?: string;
  bundleBytes: number;
  sourceBytes: number;
  /** The typecheck's wall time in its worker, first (a cold worker) and again (a warm one, as most checks are). */
  typecheckMs: { cold: number; warm: number };
  commands?: ReturnType<typeof commandBudget>;
}

/** camel-builder's `check` of a bot's files: bundle and load (the manifest's checks), typecheck, then draft-lint. */
export async function checkBot(files: Record<string, string>, options: { pool: CodeExecutor; builds?: Builds }): Promise<Checked> {
  const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
  const builds = options.builds ?? new Builds({ workers: 1 });
  const problems: string[] = [];
  let bundled: Awaited<ReturnType<typeof bundleBot>> | undefined;
  try {
    bundled = await bundleBot(code, "bot.ts", { pool: options.pool, builds });
  } catch (error) {
    if (!(error instanceof BundleError)) throw error;
    problems.push(...error.problems.map(problem => `${problem.file ? `${problem.file}:${problem.line ?? ""} ` : ""}${problem.message}`));
  }
  const timed = async () => {
    const started = performance.now();
    const found = await builds.typecheck(code).catch(error => (error instanceof BundleError ? error.problems : Promise.reject(error)));
    return { found, ms: Math.round(performance.now() - started) };
  };
  const cold = await timed();
  const warm = await timed();
  problems.push(...cold.found.map(problem => `${problem.file ?? ""}:${problem.line ?? ""} ${problem.message}`));
  if (!options.builds) await builds.close();
  const warnings = bundled ? lintDraft(code, bundled.handlers) : [];
  return {
    ok: problems.length === 0, problems, warnings, bundleBytes: bundled ? Buffer.byteLength(bundled.script) : 0,
    sourceBytes: Object.values(code).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    typecheckMs: { cold: cold.ms, warm: warm.ms },
    ...(bundled ? { manifest: bundled.manifest, handlers: bundled.handlers, script: bundled.script, commands: commandBudget(bundled.manifest) } : {}),
  };
}

/** One `ctx.agent(key, name).send(text, options)`: which agent, the conversation's key, the turn's id. */
export interface AgentSend { name: string | null; key: string; text: string; options: AgentSendOptions; turn: string }

/**
 * What one event did: its outcome, the Discord actions recorded, every Discord call made (`calls`, refused ones too),
 * its SQL and logs, its agents' sends and its `ctx.voice` calls. A command Discord refused (`requires`) or a message
 * camel wouldn't deliver (messageEvents "addressed") ran nothing: its outcome says why (reason "refused" or
 * "not_delivered").
 */
export interface Run {
  outcome: EventOutcome;
  actions: PreviewAction[];
  calls: Array<{ method: string; args: unknown[] }>;
  sql: string[];
  logs: string[];
  agentSends: AgentSend[];
  voice: Array<{ method: string; args: unknown[] }>;
}

type Person = { id: string; name: string };
/** Where an event happens and who does it (Ada in guild A's #general by default). */
type At = { guild?: string; channel?: string; user?: Person };

/**
 * A bot from templates, running event by event. Its time is real (bot code reads Date.now()); a timer's alarm is fired
 * by hand (`alarm()`), at the time it was set for, as a preview's test channel fires one.
 */
export class TemplateRig {
  version: BotVersion;
  readonly pool: V8Exec;
  /** Alarms and schedules the bot set, by name: when (epoch ms) or its spec. */
  readonly alarms = new Map<string, number>();
  readonly runs: Run[] = [];
  /** Roles people hold in the test servers (the bot's addRole and removeRole change them). */
  readonly roles = new Map<string, Set<string>>();
  /** Errors Discord gives a send to these channels, as camel-bots words them. */
  readonly refuse = new Map<string, string>();
  /** Errors Discord gives giving or taking these roles. */
  readonly refuseRoles = new Map<string, string>();
  /**
   * Errors any ctx.discord call throws, by method ("kick", "ban", "timeout", "deleteMessage", "addRole", "dm",
   * "createThread"…), or by method and one of its ids ("kick:<user>", "send:<channel>", "addRole:<role>"); and
   * "agent.send" for ctx.agent().send. As camel-bots words them: "slow down: …" is a cap, "Missing Permissions" a refusal.
   */
  readonly refusals = new Map<string, string>();
  /** Every agent send, across runs. */
  readonly agentSends: AgentSend[] = [];
  /** Who is in which voice channel (ctx.voice.channelOf), and the calls the bot is in (ctx.voice.list), by server. */
  readonly inVoice = new Map<string, string>();
  readonly calls = new Map<string, { channel: string; speaks: boolean; since: number }>();
  /** What fetchMessages reads back from a channel or thread, oldest first (a ticket's messages, say). */
  readonly history = new Map<string, FetchedMessage[]>();
  ai: BotHost["ai"] = async request => ({ text: `echo: ${request.prompt ?? ""}` });
  decide: BotHost["decide"] = async request => {
    const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: 0.01 }])) });
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  private readonly db: LocalDatabase;
  private readonly dir: string;
  private readonly sent = new Set<string>();
  private readonly layouts = new Set<string>();
  private next = 900000000000000000n;

  private constructor(version: BotVersion, pool: V8Exec) {
    this.version = version;
    this.pool = pool;
    this.dir = mkdtempSync(join(tmpdir(), "camel-template-rig-"));
    this.db = new LocalDatabase(join(this.dir, "bot.sqlite"), DEFAULT_LIMITS);
    this.db.restore({ rows: [] });
  }

  /** A bot from catalog ids (or its files), bundled once. */
  static async start(from: string[] | Record<string, string>, pool: V8Exec): Promise<TemplateRig> {
    const files = Array.isArray(from) ? (await assembleTemplate(from)).files : from;
    const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
    const { script, manifest } = await bundleBot(code, "bot.ts", { pool });
    return new TemplateRig({ bot: BOT, version: 1, script, manifest, createdAt: 0 }, pool);
  }

  /** Run new code against the same database (a new version of the bot, released). */
  async update(files: Record<string, string>): Promise<void> {
    const code = Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
    const { script, manifest } = await bundleBot(code, "bot.ts", { pool: this.pool });
    this.version = { ...this.version, version: this.version.version + 1, script, manifest };
  }

  close() {
    this.db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  private id(): string {
    return String(++this.next);
  }

  /** A message (Ada's in #general). With the manifest's messageEvents "addressed", one not addressed isn't delivered. */
  message(content: string, options: At & { fromBot?: true; forOtherBot?: true; mentionsBot?: boolean; replyTo?: string } = {}): Promise<Run> {
    const user = options.user ?? { id: IDS.ada, name: "Ada" };
    if (this.version.manifest.messageEvents === "addressed" && !options.mentionsBot) return Promise.resolve(this.skipped("not_delivered", "messageEvents \"addressed\": camel delivers only messages addressed to the bot"));
    return this.run({
      kind: "message", bot: BOT, guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.general, user, at: Date.now(),
      message: {
        id: this.id(), content, mentionsBot: options.mentionsBot ?? false, ...(options.replyTo ? { replyTo: options.replyTo } : {}),
        ...(options.forOtherBot ? { forOtherBot: true } : {}), ...(options.fromBot ? { fromBot: { depth: 1 } } : {}),
      },
    } as BotEvent);
  }

  /**
   * A slash command, by group and name ("verify setup"), or by name when only one command has it (the ungrouped one when
   * one is), as a preview takes it. A bot of one template module registers its commands without their group
   * (`COMMAND_NAMES`), and "verify setup" finds its `/setup` too, so a module's tests read the same in any bot. As
   * Discord does, one with `requires` is refused someone without those permissions: Ada (the owner) has them all, Bo
   * and Cy only the `permissions` given.
   */
  command(name: string, options: Record<string, string | number | boolean> = {}, at: At & { permissions?: CommandPermission[] } = {}): Promise<Run> {
    const commands = this.version.manifest.commands ?? [];
    const [first = "", second] = name.trim().split(/\s+/);
    const flat = second !== undefined && !commands.some(entry => entry.group === first);
    const command = second !== undefined ? findCommand(commands, second, first) ?? (flat ? findCommand(commands, second) : undefined)
      : findCommand(commands, first, undefined, true);
    const groups = commands.filter(entry => entry.name === first && entry.group !== undefined).map(entry => `/${commandPath(entry)}`);
    if (!command && second === undefined && groups.length > 1) throw new Error(`/${first} is in more than one group (${groups.join(", ")}): name it with its group`);
    const user = at.user ?? { id: IDS.ada, name: "Ada" };
    if (command && user.id !== OWNER) {
      const bits = (at.permissions ?? []).reduce((all, permission) => all | COMMAND_PERMISSION_BITS[permission], 0n);
      const denied = deniedCommand(command, { permissions: String(bits) });
      if (denied) return Promise.resolve(this.skipped("refused", denied));
    }
    const users = Object.fromEntries(Object.values(options).filter((value): value is string => typeof value === "string" && Object.hasOwn(NAMES, value))
      .map(id => [id, { id, name: NAMES[id]!, avatar: `https://cdn.discordapp.com/embed/avatars/${Number(id.slice(-1)) % 5}.png` }]));
    return this.run({
      kind: "command", bot: BOT, guild: at.guild ?? IDS.guildA, channel: at.channel ?? IDS.general, user, at: Date.now(),
      name: command?.name ?? name, ...(command?.group ? { group: command.group } : {}), options,
      interaction: { id: this.id(), token: "rig", ...(command?.ephemeral ? { ephemeral: true } : {}) },
      ...(Object.keys(users).length ? { resolved: { users } } : {}),
    } as BotEvent);
  }

  /** Someone joining or leaving a server (the `member` handler; Cy by default). */
  member(action: "join" | "leave", options: { guild?: string; user?: Person; bot?: true } = {}): Promise<Run> {
    const user = options.user ?? { id: IDS.cy, name: "Cy" };
    return this.run({
      kind: "member", bot: BOT, guild: options.guild ?? IDS.guildA, channel: null, at: Date.now(), action,
      user: { ...user, avatar: `https://cdn.discordapp.com/embed/avatars/${Number(user.id.slice(-1)) % 5}.png` },
      member: { bot: options.bot === true, ...(action === "join" ? { joinedAt: Date.now() } : {}) },
    } as BotEvent);
  }

  /** A click (or a form's submit, with `modal` and `fields`) on a component of the bot's message `messageId`. */
  click(customId: string, options: { messageId?: string; values?: string[]; modal?: string; fields?: Record<string, string>; guild?: string; channel?: string; user?: Person } = {}): Promise<Run> {
    return this.run({
      kind: "interaction", bot: BOT, guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.general, user: options.user ?? { id: IDS.ada, name: "Ada" }, at: Date.now(),
      customId, interaction: { id: this.id(), token: "rig" }, ...(options.messageId ? { message: { id: options.messageId } } : {}),
      ...(options.values ? { values: options.values } : {}), ...(options.modal ? { modal: options.modal } : {}), ...(options.fields ? { fields: options.fields } : {}),
    } as BotEvent);
  }

  /**
   * An agent's turn ending, as its `agent` event: `key` the conversation (the last send's when left out), `text` the
   * answer. `name` defaults to the agent of the last send for that key; the event's place is that send's.
   */
  agent(reply: { key?: string; text?: string; name?: string; phase?: "done" | "error"; error?: { code: "budget" | "service" | "failed" | "stopped"; message: string }; data?: Record<string, string>; stopped?: "time" | "budget"; messages?: string[] } & At = {}): Promise<Run> {
    const send = [...this.agentSends].reverse().find(found => reply.key === undefined || found.key === reply.key);
    const name = reply.name ?? send?.name ?? Object.keys(this.version.manifest.agents ?? {})[0] ?? "agent";
    return this.run({
      kind: "agent", bot: BOT, at: Date.now(), guild: reply.guild ?? IDS.guildA, channel: reply.channel ?? IDS.general, user: reply.user ?? send?.options.user ?? null,
      agent: { name, key: reply.key ?? send?.key ?? "rig" }, turn: send?.turn ?? "turn-0", phase: reply.phase ?? (reply.error ? "error" : "done"),
      text: reply.text ?? "", messages: reply.messages ?? [], data: reply.data ?? send?.options.data ?? {},
      ...(reply.error ? { error: reply.error } : {}), ...(reply.stopped ? { stopped: reply.stopped } : {}),
    } as BotEvent);
  }

  /** One of the bot's tools called by its agent (`tools[name].run(args, ctx, call)`): `outcome.result` is what it returned. */
  tool(name: string, args: Record<string, unknown> = {}, call: At & { agent?: string; key?: string; id?: string } = {}): Promise<Run> {
    return this.run({
      kind: "tool", bot: BOT, at: Date.now(), name, args, guild: call.guild ?? IDS.guildA, channel: call.channel ?? IDS.general,
      user: call.user ?? { id: IDS.ada, name: "Ada" },
      call: { id: call.id ?? this.id(), agent: { name: call.agent ?? Object.keys(this.version.manifest.agents ?? {})[0] ?? "agent", key: call.key ?? "rig" }, turn: null },
    } as BotEvent);
  }

  /** What someone said in the voice call (a `speech` event; Ada in the lounge, addressed by default). */
  speech(text: string, options: At & { addressed?: boolean; seconds?: number; language?: string | null } = {}): Promise<Run> {
    return this.run({
      kind: "speech", bot: BOT, at: Date.now(), guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.lounge, user: options.user ?? { id: IDS.ada, name: "Ada" },
      text, seconds: options.seconds ?? 2, language: options.language ?? "en", addressed: options.addressed ?? true, startedAt: Date.now() - 2_000,
    } as BotEvent);
  }

  /** Someone joining, leaving or moving between voice channels (a `voice` event; Cy into the lounge by default). */
  voiceChange(action: "join" | "leave" | "move", options: { guild?: string; channel?: string | null; from?: string; user?: Person; bot?: true } = {}): Promise<Run> {
    const user = options.user ?? { id: IDS.cy, name: "Cy" };
    const channel = action === "leave" ? null : options.channel ?? IDS.lounge;
    if (channel) this.inVoice.set(user.id, channel); else this.inVoice.delete(user.id);
    return this.run({
      kind: "voice", bot: BOT, at: Date.now(), action, guild: options.guild ?? IDS.guildA, channel, ...(options.from ? { from: options.from } : {}),
      user, member: { bot: options.bot === true },
    } as BotEvent);
  }

  /** A manifest schedule firing (core's hourly sweep, `core:sweep`, say), whatever its time. */
  schedule(name: string): Promise<Run> {
    const now = Date.now();
    return this.run({ kind: "schedule", bot: BOT, name, at: now, guild: null, channel: null, user: null, scheduledAt: now, firedAt: now } as BotEvent);
  }

  /** A POST to one of the bot's webhooks (its `webhook` handler), with a text body. */
  webhook(name: string, body: string, options: { headers?: Record<string, string>; query?: Record<string, string[]>; contentType?: string } = {}): Promise<Run> {
    const now = Date.now();
    return this.run({
      kind: "webhook", bot: BOT, name, method: "POST", headers: options.headers ?? {}, query: options.query ?? {},
      // As the host sends it (src/app/webhooks.ts): the bytes as base64, which the sandbox turns into body and rawBody.
      contentType: options.contentType ?? "application/json", rawBody: Buffer.from(body, "utf8").toString("base64"), receivedAt: now, at: now,
      guild: null, channel: null, user: null,
    } as BotEvent);
  }

  /** A Twitch channel the bot hears going live (with a made-up stream) or offline (its `twitch` handler). */
  twitch(action: "online" | "offline", login: string, stream: { title?: string; game?: string; type?: string } = {}): Promise<Run> {
    const now = Date.now();
    return this.run({
      kind: "twitch", bot: BOT, at: now, guild: null, channel: null, user: null, action,
      streamer: { id: `tw-${login}`, login, name: login, url: `https://www.twitch.tv/${login}` },
      ...(action === "online" ? { stream: { id: `st-${login}-${now}`, type: stream.type ?? "live", startedAt: now, thumbnail: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-1280x720.jpg`, ...(stream.title ? { title: stream.title } : {}), ...(stream.game ? { game: stream.game } : {}) } } : {}),
    } as BotEvent);
  }

  /** A new item in a feed the bot watches (its `feed` handler). */
  feed(url: string, item: { title: string; link: string; id?: string; summary?: string; image?: string }, name?: string): Promise<Run> {
    return this.run({
      kind: "feed", bot: BOT, at: Date.now(), guild: null, channel: null, user: null, feed: { url, ...(name ? { name } : {}) },
      item: { id: item.id ?? item.link, title: item.title, link: item.link, published: new Date().toISOString(), author: null, summary: item.summary ?? "", ...(item.image ? { image: item.image } : {}) },
    } as BotEvent);
  }

  /** New entries in the ER:LC private server's logs (its `erlc` handler). */
  erlc(entries: unknown[], server = { id: "erlc-1", name: "Test County" }): Promise<Run> {
    return this.run({ kind: "erlc", bot: BOT, at: Date.now(), guild: null, channel: null, user: null, server, entries } as BotEvent);
  }

  /** A message in a channel's history, as fetchMessages reads it back (oldest first), with a Discord-like id. */
  addHistory(channel: string, content: string, options: { user?: Person & { bot?: boolean }; at?: number } = {}): FetchedMessage {
    const user = options.user ?? { id: IDS.ada, name: "Ada" };
    const message: FetchedMessage = { id: this.id(), content, at: options.at ?? Date.now(), author: { id: user.id, name: user.name, avatar: `https://cdn.discordapp.com/embed/avatars/${Number(user.id.slice(-1)) % 5}.png`, bot: user.bot === true } };
    this.history.set(channel, [...(this.history.get(channel) ?? []), message]);
    return message;
  }

  /** Fire an alarm (core's timer by default) as if its time had come; undefined when it isn't set. */
  async alarm(name = "core:timer"): Promise<Run | undefined> {
    const when = this.alarms.get(name);
    if (when === undefined) return undefined;
    this.alarms.delete(name);
    return this.run({ kind: "schedule", bot: BOT, name, at: Date.now(), guild: null, channel: null, user: null, once: true, scheduledAt: when, firedAt: Date.now() } as BotEvent);
  }

  /** Read the bot's database between events. */
  query<T = SqlRow>(sql: string, ...params: SqlValue[]): T[] {
    this.db.begin();
    try { return this.db.query(sql, params) as T[]; } finally { this.db.abort(); }
  }

  /** Change the bot's database between events (a test moving time on). */
  exec(sql: string, ...params: SqlValue[]): void {
    this.db.begin();
    this.db.exec(sql, params);
    this.commit();
  }

  private commit() {
    const prepared = this.db.prepareCommit();
    if (prepared) this.db.finishCommit({ seq: prepared.seq, hash: prepared.hash });
  }

  /** The last reply's or send's message ids (to click on its components). */
  lastMessageId(run: Run): string {
    const sent = run.actions.filter(action => action.type === "reply" || action.type === "send");
    const last = sent[sent.length - 1];
    if (!last || !("id" in last)) throw new Error("that run sent nothing");
    return last.id;
  }

  /** A run that never reached the bot (Discord refused the command, camel didn't deliver the message). */
  private skipped(reason: "refused" | "not_delivered", error: string): Run {
    const run: Run = { outcome: { ok: false, reason, error, wallMs: 0, logs: [] }, actions: [], calls: [], sql: [], logs: [], agentSends: [], voice: [] };
    this.runs.push(run);
    return run;
  }

  private async run(event: BotEvent): Promise<Run> {
    const calls: Run["calls"] = [];
    const voiceCalls: Run["voice"] = [];
    const sends: AgentSend[] = [];
    const sql: string[] = [];
    const roles = this.roles;
    const history = this.history;
    const recording = new RecordingDiscordHost(event, {
      manifest: this.version.manifest,
      history: async (channel, query) => fetchPage(history.get(channel) ?? [], query),
      // As a preview's test server: Ada owns it (getServer), whoever the event is from.
      people: Object.entries(NAMES).map(([id, name]) => ({ id, name })), owner: OWNER,
      sent: async id => this.sent.has(id),
      sentLayout: async id => this.layouts.has(id),
      server: {
        state: { roles: [], channels: [], members: Object.fromEntries([...roles].map(([user, held]) => [user, [...held]])) },
        writes: {
          role: async () => {}, roleGone: async () => {}, channel: async () => {}, channelGone: async () => {},
          member: async (user, role, has) => {
            const held = roles.get(user) ?? new Set<string>();
            if (has) held.add(role); else held.delete(role);
            roles.set(user, held);
          },
        },
      },
    });
    const refuse = this.refuse, refuseRoles = this.refuseRoles, refusals = this.refusals;
    const refusalFor = (method: string, args: unknown[]) => (method === "send" ? refuse.get(String(args[0])) : undefined)
      ?? (method === "addRole" || method === "removeRole" ? refuseRoles.get(String(args[2])) : undefined)
      ?? args.filter((arg): arg is string => typeof arg === "string").map(arg => refusals.get(`${method}:${arg}`)).find(Boolean)
      ?? refusals.get(method);
    const discord = new Proxy(recording, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          calls.push({ method: String(property), args });
          const refusal = refusalFor(String(property), args);
          if (refusal) throw new Error(refusal);
          return value.apply(target, args);
        };
      },
    });
    const agentSends = this.agentSends, inVoice = this.inVoice, inCalls = this.calls;
    let turns = this.agentSends.length;
    const db = this.db;
    const alarms = this.alarms;
    const host: BotHost = {
      discord: discord as unknown as BotHost["discord"],
      // A game server's status (ctx.games): offline, unless a module's tests stub it.
      games: { status: async () => ({ online: false, players: { online: 0, max: 0 }, latencyMs: 0 }) as never },
      sql: {
        exec: async (statement, params) => { sql.push(statement); return db.exec(statement, params); },
        query: async (statement, params) => { sql.push(statement); return db.query(statement, params); },
        begin: async () => db.beginTransaction(),
        commit: async depth => db.commitTransaction(depth),
        rollback: async depth => db.rollbackTransaction(depth),
      },
      fetch: async () => ({ status: 404, headers: {}, body: "" }),
      ai: (request, options) => this.ai(request, options),
      decide: (request, options) => this.decide(request, options),
      transcribe: async () => ({ text: "", language: null, seconds: 0 }),
      images: { generate: async () => { throw new Error("no images in the template rig"); } },
      schedule: {
        every: async name => { alarms.set(name, Date.now() + 60_000); },
        at: async (name, when) => { alarms.set(name, typeof when === "number" ? Date.now() + when : Date.parse(when)); },
        cancel: async name => { alarms.delete(name); },
      },
      agent: {
        send: async (name, key, text, options) => {
          const refusal = refusals.get("agent.send");
          if (refusal) throw new Error(refusal);
          const send = { name, key, text, options, turn: `turn-${++turns}` };
          sends.push(send);
          agentSends.push(send);
          return { turn: send.turn };
        },
        stop: async () => {}, reset: async () => {},
      },
      // A call is one channel per server; joining another moves it. channelOf reads `inVoice`.
      voice: {
        join: async (channel, options) => {
          voiceCalls.push({ method: "join", args: [channel, options] });
          const guild = event.guild ?? IDS.guildA;
          const where = channel ?? (event.user ? inVoice.get(event.user.id) : undefined);
          if (!where) throw new Error("you aren't in a voice channel: join one first, or pick one");
          inCalls.set(guild, { channel: where, speaks: this.version.manifest.speak === true, since: Date.now() });
          return { channel: where, guild };
        },
        channelOf: async (user, guild) => { voiceCalls.push({ method: "channelOf", args: [user, guild] }); return inVoice.get(user) ?? null; },
        leave: async guild => { voiceCalls.push({ method: "leave", args: [guild] }); return { left: inCalls.delete(guild ?? event.guild ?? IDS.guildA) }; },
        stop: async guild => { voiceCalls.push({ method: "stop", args: [guild] }); return { stopped: inCalls.has(guild ?? event.guild ?? IDS.guildA) }; },
        list: async () => { voiceCalls.push({ method: "list", args: [] }); return [...inCalls].map(([guild, call]) => ({ guild, ...call })); },
        say: async (text, options) => { voiceCalls.push({ method: "say", args: [text, options] }); return { queued: 0 }; },
        prompt: async (instructions, options) => { voiceCalls.push({ method: "prompt", args: [instructions, options] }); return { queued: 0 }; },
        play: async (source, options) => { voiceCalls.push({ method: "play", args: [source, options] }); return { track: "au_1", position: 0 }; },
        audio: async options => { voiceCalls.push({ method: "audio", args: [options] }); return { playing: null, queue: [], volume: 0.5, paused: false }; },
      },
      // The outcome has the event's logs.
      log: () => {},
    };
    db.begin();
    const outcome = await runEvent({ version: this.version, event, host, pool: this.pool });
    if (outcome.ok) this.commit();
    else db.abort();
    for (const action of recording.actions) {
      if (action.type === "reply" || action.type === "send") {
        this.sent.add(action.id);
        if (action.message.layout) this.layouts.add(action.id);
      }
      if (action.type === "edit" && action.message.layout) this.layouts.add(action.messageId);
    }
    const run: Run = { outcome, actions: recording.actions, calls, sql, logs: outcome.logs.map(log => `${log.level}: ${log.message}`), agentSends: sends, voice: voiceCalls };
    this.runs.push(run);
    return run;
  }
}

/** Messages as Discord pages them: the newest `limit`, or the `limit` before or after a message; oldest first. */
function fetchPage(messages: readonly FetchedMessage[], query: FetchOptions & { limit: number }): FetchedMessage[] {
  const before = query.before ? BigInt(query.before) : null, after = query.after ? BigInt(query.after) : null;
  const sorted = [...messages].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1));
  if (after !== null) return sorted.filter(message => BigInt(message.id) > after).slice(0, query.limit);
  return sorted.filter(message => before === null || BigInt(message.id) < before).slice(-query.limit);
}

/** Every text of a message (content, embeds, a layout's texts and button labels), joined: what a test reads. */
export function textOf(message: unknown): string {
  const parts: string[] = [];
  const walk = (value: unknown) => {
    if (typeof value === "string") return;
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, unknown>;
    for (const key of ["content", "description", "title", "label", "placeholder", "value", "name"]) if (typeof record[key] === "string") parts.push(record[key] as string);
    if (typeof record.text === "string") parts.push(record.text);
    if (Array.isArray(record.text)) parts.push(...(record.text as string[]));
    for (const inner of Object.values(record)) if (typeof inner === "object") walk(inner);
  };
  walk(message);
  return parts.join("\n");
}

/** Every customId in a message, with its component (to click it in a test). */
export function components(message: unknown): Array<Record<string, Json>> {
  const found: Array<Record<string, Json>> = [];
  const walk = (value: unknown) => {
    if (Array.isArray(value)) return value.forEach(walk);
    if (!value || typeof value !== "object") return;
    const record = value as Record<string, Json>;
    if (typeof record.customId === "string") found.push(record);
    for (const inner of Object.values(record)) if (typeof inner === "object") walk(inner);
  };
  walk(message);
  return found;
}

/** The message of a run's last reply, send or edit. */
export function lastMessage(run: Run): unknown {
  const shown = run.actions.filter(action => action.type === "reply" || action.type === "send" || action.type === "edit");
  const last = shown[shown.length - 1];
  return last && "message" in last ? last.message : undefined;
}

// streams: ctx.twitch and ctx.feeds for a rig, in the shapes of bot-sdk.d.ts's Twitch and Feeds, and events sent as
// they are. The rig's host has neither (nor fetch answers, secrets, or a member who left), and its functions stay as
// they are: `withFakes` gives TemplateRig.start a pool whose executions answer those ctx calls from the fakes before the
// rig's host sees them, on the same wire the runtime uses (run.ts's tool names: twitch_stream, feeds_watch…).
import type { Guest } from "../src/runtime/codemode.ts";
import type { FeedItem, FeedSubscription, TwitchChannel, TwitchClip, TwitchFollow, TwitchStream, TwitchVideo } from "../src/types.ts";

/**
 * ctx.twitch: the channels, live streams and past broadcasts a test sets (`add`, `streams`, `videos`), and what the bot
 * hears (`following`: the manifest's are set by the test; follow and unfollow change the rest, 100 at most). `fail`
 * makes a call throw: by method ("follow") or method and login ("channel:sam"), in camel-bots' words.
 */
export class FakeTwitch {
  readonly channels = new Map<string, TwitchChannel>();
  readonly streams = new Map<string, TwitchStream>();
  readonly videoList = new Map<string, TwitchVideo[]>();
  readonly heard = new Map<string, Omit<TwitchFollow, "login">>();
  readonly fail = new Map<string, string>();
  readonly calls: Array<{ method: string; login?: string }> = [];
  limit = 100;

  /** A channel Twitch has: its login lowercase, the rest made up unless given. */
  add(login: string, fields: Partial<TwitchChannel> = {}): TwitchChannel {
    const channel: TwitchChannel = {
      id: `tw-${login}`, login, name: login[0]!.toUpperCase() + login.slice(1), url: `https://www.twitch.tv/${login}`, avatar: `https://static-cdn.jtvnw.net/${login}.png`,
      description: "", broadcasterType: "", createdAt: 0, title: "", game: "", tags: [], language: "en", ...fields,
    };
    this.channels.set(login, channel);
    return channel;
  }

  /** A live stream of an added channel (`id` and `startedAt` as a go-live event of it says). */
  live(login: string, fields: Partial<TwitchStream> = {}): TwitchStream {
    const channel = this.channels.get(login) ?? this.add(login);
    const stream: TwitchStream = {
      id: `st-${login}`, login, name: channel.name, url: channel.url, title: "", game: "", viewers: 1, startedAt: Date.now(),
      thumbnail: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-1280x720.jpg?t=${Date.now()}`, tags: [], language: "en", mature: false, ...fields,
    };
    this.streams.set(login, stream);
    return stream;
  }

  private called(method: string, login?: string) {
    this.calls.push({ method, ...(login !== undefined ? { login } : {}) });
    const error = this.fail.get(login !== undefined ? `${method}:${login}` : method) ?? this.fail.get(method);
    if (error) throw new Error(error);
  }

  async channel(login: string): Promise<TwitchChannel | null> { this.called("channel", login); return this.channels.get(login.toLowerCase()) ?? null; }
  async stream(login: string): Promise<TwitchStream | null> { this.called("stream", login); return this.streams.get(login.toLowerCase()) ?? null; }
  async clips(login: string): Promise<TwitchClip[]> { this.called("clips", login); return []; }
  async videos(login: string, options: { type?: string; limit?: number } = {}): Promise<TwitchVideo[]> {
    this.called("videos", login);
    return (this.videoList.get(login) ?? []).filter(video => !options.type || options.type === "all" || video.type === options.type).slice(0, options.limit ?? 5);
  }
  async follow(login: string): Promise<{ followed: boolean }> {
    this.called("follow", login);
    if (!this.channels.has(login)) throw new Error(`there's no Twitch channel "${login}"`);
    if (this.heard.has(login)) return { followed: false };
    if (this.heard.size >= this.limit) throw new Error(`a bot hears ${this.limit} Twitch channels at most, and this one would hear ${this.heard.size + 1} (with this one): unfollow some (ctx.twitch.unfollow)`);
    this.heard.set(login, { from: "follow", status: "listening" });
    return { followed: true };
  }
  async unfollow(login: string): Promise<{ unfollowed: boolean }> {
    this.called("unfollow", login);
    if (this.heard.get(login)?.from === "manifest") throw new Error(`"${login}" is in the manifest's twitch.channels: release a version without it to stop hearing it`);
    return { unfollowed: this.heard.delete(login) };
  }
  async following(): Promise<TwitchFollow[]> { this.called("following"); return [...this.heard].map(([login, entry]) => ({ login, ...entry })); }
}

/**
 * ctx.feeds: what each URL reads (`items`, newest first; an Error's text to throw instead; an unknown URL answers
 * HTTP 404, as YouTube does for a channel that doesn't exist) and what the bot watches (`watched`: the manifest's are
 * set by the test as "manifest"), 20 at most.
 */
export class FakeFeeds {
  readonly items = new Map<string, FeedItem[] | Error>();
  readonly watched = new Map<string, "manifest" | "dynamic">();
  readonly calls: Array<{ method: string; url?: string }> = [];
  limit = 20;

  async watch(url: string): Promise<void> {
    this.calls.push({ method: "watch", url });
    if (!this.watched.has(url) && this.watched.size >= this.limit) throw new Error(`Feed limit: ${this.limit} per bot and 100 per owner`);
    if (!this.watched.has(url)) this.watched.set(url, "dynamic");
  }
  async unwatch(url: string): Promise<void> {
    this.calls.push({ method: "unwatch", url });
    if (this.watched.get(url) === "manifest") throw new Error("Remove this feed from the manifest");
    this.watched.delete(url);
  }
  async list(): Promise<FeedSubscription[]> { this.calls.push({ method: "list" }); return [...this.watched.keys()].map(url => ({ url })); }
  async read(url: string): Promise<FeedItem[]> {
    this.calls.push({ method: "read", url });
    const found = this.items.get(url);
    if (found instanceof Error) throw found;
    if (!found) throw new Error("The feed answered HTTP 404");
    return found;
  }
}

/** A ctx call answered by a test (`{ value }`, null too, or a throw), or undefined for the rig's host to answer. */
export type FakeAnswer = (tool: string, args: Record<string, unknown>) => { value: unknown } | undefined;

/**
 * A pool whose executions answer ctx.twitch from `twitch`, ctx.feeds from `feeds`, any other ctx call `answer` takes
 * (`fetch` for ctx.fetch, `discord_fetch_member`, `discord_get_server`…), and see `secrets` as ctx.secrets (each its
 * stand-in, which ctx.fetch's answer sees unchanged): `TemplateRig.start(ids, withFakes(pool, { twitch, feeds }))`.
 * Which calls are answered here is decided at once, so the rest reach the host in the order they were made.
 */
export function withFakes(pool: V8Exec, fakes: { twitch?: FakeTwitch; feeds?: FakeFeeds; answer?: FakeAnswer; secrets?: Record<string, string> }): V8Exec {
  const fake = (tool: string, args: Record<string, unknown>): Promise<unknown> | undefined => {
    const login = String(args.login ?? ""), url = String(args.url ?? "");
    const twitch = fakes.twitch, feeds = fakes.feeds;
    const options = (args.options ?? {}) as { type?: string; limit?: number };
    const calls: Record<string, (() => Promise<unknown>) | undefined> = {
      ...(twitch ? {
        twitch_channel: () => twitch.channel(login), twitch_stream: () => twitch.stream(login), twitch_clips: () => twitch.clips(login),
        twitch_videos: () => twitch.videos(login, options), twitch_follow: () => twitch.follow(login), twitch_unfollow: () => twitch.unfollow(login),
        twitch_following: () => twitch.following(),
      } : {}),
      ...(feeds ? { feeds_watch: () => feeds.watch(url), feeds_unwatch: () => feeds.unwatch(url), feeds_list: () => feeds.list(), feeds_read: () => feeds.read(url) } : {}),
    };
    const own = calls[tool];
    if (own) return own();
    const answered = fakes.answer?.(tool, args);
    return answered ? Promise.resolve(answered.value) : undefined;
  };
  const open = (): Guest => {
    const guest = pool.open();
    return {
      get dispatched() { return guest.dispatched; },
      send: message => {
        // The execution's code ends with ctx.secrets' stand-ins (run.ts's execute): the test's, in place of none.
        const params = message.type === "request" && message.method === "execute" ? message.params as { code?: string } : undefined;
        if (params?.code && fakes.secrets && params.code.endsWith(", {});")) params.code = `${params.code.slice(0, -", {});".length)}, ${JSON.stringify(fakes.secrets)});`;
        guest.send(message);
      },
      listen: (onMessage, onClose) => guest.listen(message => {
        const request = message as { type?: string; id?: string; method?: string; params?: { name?: string; args?: Record<string, unknown> } };
        if (request?.type !== "request" || request.method !== "tool" || typeof request.params?.name !== "string") return onMessage(message);
        let answered: Promise<unknown> | undefined;
        try { answered = fake(request.params.name, request.params.args ?? {}); } catch (error) { answered = Promise.reject(error); }
        if (!answered) return onMessage(message);
        answered.then(
          value => guest.send({ type: "response", id: request.id!, result: JSON.stringify(value ?? null) }),
          error => guest.send({ type: "response", id: request.id!, error: error instanceof Error ? error.message : String(error) }),
        );
      }, onClose),
      end: () => guest.end(),
    };
  };
  return Object.assign(Object.create(pool) as V8Exec, { open });
}

/** An event sent to the rig as it is (a go-live with its own stream id and start, a feed item with its own date). */
export function sendEvent(rig: TemplateRig, event: BotEvent): Promise<Run> {
  return rig["run"](event);
}
