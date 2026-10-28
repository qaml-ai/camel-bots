// Checking and running bots made from templates (templates/README.md), for tests/templates.test.ts and every module's
// own tests. `checkBot` does what camel-builder's `check` does (the real bundle, typecheck in a worker under its limits,
// and draft-lint), timed. `TemplateRig` runs events through the real runtime the way a preview does: v8-exec, Discord
// as the preview's RecordingDiscordHost (messages checked as live checks them, nothing sent), and the bot's database
// as live keeps it (src/storage/local-db.ts: the SQL guard, an event's writes kept only when it succeeds).
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lintDraft } from "../src/api/draft-lint.ts";
import { RecordingDiscordHost, type PreviewAction } from "../src/app/preview.ts";
import { commandCharacters, COMMAND_LIMITS } from "../src/discord/commands.ts";
import { Builds, BundleError, bundleBot, runEvent, V8Exec, type CodeExecutor } from "../src/runtime/index.ts";
import { DEFAULT_LIMITS, LocalDatabase } from "../src/storage/local-db.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import type { BotEvent, BotHost, BotManifest, BotVersion, DecisionItem, EventOutcome, FetchedMessage, FetchOptions, HandlerName, Json, SqlRow, SqlValue } from "../src/types.ts";

export const BOT = "btemplatetest0001";
/** Snowflake-shaped ids: two servers, their channels, three people. */
export const IDS = {
  guildA: "100000000000000001", guildB: "100000000000000002",
  general: "200000000000000001", levels: "200000000000000002", spam: "200000000000000003", otherGeneral: "200000000000000011",
  ada: "300000000000000001", bo: "300000000000000002", cy: "300000000000000003",
  roleA: "400000000000000001", roleB: "400000000000000002", roleC: "400000000000000003",
} as const;
const NAMES: Record<string, string> = { [IDS.ada]: "Ada", [IDS.bo]: "Bo", [IDS.cy]: "Cy" };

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

/** What one event did: its outcome, the Discord actions recorded, every Discord call made, its SQL and logs. */
export interface Run {
  outcome: EventOutcome;
  actions: PreviewAction[];
  calls: Array<{ method: string; args: unknown[] }>;
  sql: string[];
  logs: string[];
}

type Person = { id: string; name: string };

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

  message(content: string, options: { guild?: string; channel?: string; user?: Person; fromBot?: true; forOtherBot?: true; mentionsBot?: boolean } = {}): Promise<Run> {
    const user = options.user ?? { id: IDS.ada, name: "Ada" };
    return this.run({
      kind: "message", bot: BOT, guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.general, user, at: Date.now(),
      message: { id: this.id(), content, mentionsBot: options.mentionsBot ?? false, ...(options.forOtherBot ? { forOtherBot: true } : {}), ...(options.fromBot ? { fromBot: { depth: 1 } } : {}) },
    } as BotEvent);
  }

  command(name: string, options: Record<string, string | number | boolean> = {}, at: { guild?: string; channel?: string; user?: Person } = {}): Promise<Run> {
    const command = this.version.manifest.commands?.find(found => found.name === name);
    const users = Object.fromEntries(Object.values(options).filter((value): value is string => typeof value === "string" && Object.hasOwn(NAMES, value))
      .map(id => [id, { id, name: NAMES[id]!, avatar: `https://cdn.discordapp.com/embed/avatars/${Number(id.slice(-1)) % 5}.png` }]));
    return this.run({
      kind: "command", bot: BOT, guild: at.guild ?? IDS.guildA, channel: at.channel ?? IDS.general, user: at.user ?? { id: IDS.ada, name: "Ada" }, at: Date.now(),
      name, options, interaction: { id: this.id(), token: "rig", ...(command?.ephemeral ? { ephemeral: true } : {}) },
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

  private async run(event: BotEvent): Promise<Run> {
    const calls: Run["calls"] = [];
    const sql: string[] = [];
    const roles = this.roles;
    const history = this.history;
    const recording = new RecordingDiscordHost(event, {
      manifest: this.version.manifest,
      history: async (channel, query) => fetchPage(history.get(channel) ?? [], query),
      // As a preview's test server: Ada owns it (getServer), whoever the event is from.
      people: Object.entries(NAMES).map(([id, name]) => ({ id, name })), owner: IDS.ada,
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
    const refuse = this.refuse, refuseRoles = this.refuseRoles;
    const discord = new Proxy(recording, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          calls.push({ method: String(property), args });
          const refusal = property === "send" ? refuse.get(String(args[0]))
            : property === "addRole" || property === "removeRole" ? refuseRoles.get(String(args[2])) : undefined;
          if (refusal) throw new Error(refusal);
          return value.apply(target, args);
        };
      },
    });
    const db = this.db;
    const alarms = this.alarms;
    const host: BotHost = {
      discord: discord as unknown as BotHost["discord"],
      sql: {
        exec: async (statement, params) => { sql.push(statement); return db.exec(statement, params); },
        query: async (statement, params) => { sql.push(statement); return db.query(statement, params); },
        begin: async () => db.beginTransaction(),
        commit: async () => db.commitTransaction(),
        rollback: async () => db.rollbackTransaction(),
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
      agent: { send: async () => ({ turn: "rig" }), stop: async () => {}, reset: async () => {} },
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
    const run = { outcome, actions: recording.actions, calls, sql, logs: outcome.logs.map(log => `${log.level}: ${log.message}`) };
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
