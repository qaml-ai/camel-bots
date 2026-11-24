// Checking and running bots made from templates (templates/README.md), for tests/templates.test.ts and every module's
// own tests. `checkBot` does what camel-builder's `check` does (the real bundle, typecheck in a worker under its limits,
// and draft-lint), timed. `TemplateRig` runs events through the real runtime the way a preview does: workerd, Discord
// as the preview's RecordingDiscordHost (messages checked as live checks them, nothing sent), and a local SQLite DB
// enforcing read-only data handlers and event-level rollback. Ada owns
// both test servers, as the person owns a preview's: her commands pass any `requires`, Bo's and Cy's need permissions
// given. A module's dashboard page (ui/<id>.tsx) is compiled by the real page compiler, and its data and methods are
// called as camel calls them (`page`, `pageAs` and PAGE_PEOPLE). templates/README.md ("Testing a module") says how to
// use it.
import { mkdtempSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { lintDraft } from "../src/api/draft-lint.ts";
import { pagePickerFields, type PagePickerField } from "../src/api/page-fields.ts";
import { compilePages } from "../src/api/pages.ts";
import { CONFIG_CHANNEL_KINDS } from "../src/shared/bot-config.ts";
import { pageEvent } from "../src/app/page-calls.ts";
import { RecordingDiscordHost, type PreviewAction } from "../src/app/preview.ts";
import { PAGE_LIMITS, uiWarnings, type PageRights } from "../src/shared/bot-ui.ts";
import type { PageTree } from "../src/shared/pages/tree.ts";
import { commandCharacters, commandPath, COMMAND_LIMITS, COMMAND_PERMISSION_BITS, deniedCommand, findCommand } from "../src/discord/commands.ts";
import { interactionPermissions } from "../src/discord/manage.ts";
import { Builds, BundleError, bundleBot, runEvent, LocalWorkerdExec, type CodeExecutor } from "../src/runtime/index.ts";
import { BUNDLE_LIMITS, codeOf } from "../src/runtime/build.ts";
import { DEFAULT_LIMITS, SqlRefused } from "../src/storage/index.ts";
import { classify, keylessTable } from "../src/storage/sql-text.ts";
import { assembleTemplate, TEMPLATES } from "../src/templates/assemble.ts";
import type { AgentSendOptions, BotEvent, BotHost, BotManifest, BotVersion, CommandPermission, DecisionItem, EventOutcome, Feeds, FetchedMessage, FetchOptions, HandlerName, Json, RobloxHost, SqlRow, SqlValue, TwitchHost } from "../src/types.ts";

const READ_ONLY_REFUSAL = "data handlers only read; do this in a method";
const MAX_RIG_TRANSACTIONS = 16;

/** Lightweight synchronous SQLite handle for `TemplateRig` with savepoints, read-only enforcement, and schema checks. */
export class RigDatabase {
  private readonly db: DatabaseSync;
  private inEvent = false;
  private readOnly = false;
  private depth = 0;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec("pragma journal_mode = wal; pragma foreign_keys = on");
    const pageSize = Number((this.db.prepare("pragma page_size").get() as { page_size: number }).page_size);
    this.db.exec(`pragma max_page_count = ${Math.max(1, Math.floor(DEFAULT_LIMITS.maxBytes / pageSize))}`);
  }

  begin(readOnly = false): void {
    if (this.inEvent) throw new Error("An event is already open");
    this.inEvent = true;
    this.readOnly = readOnly;
    this.depth = 0;
    this.db.exec(readOnly ? "pragma query_only = on; begin" : "pragma query_only = off; begin immediate");
  }

  exec(sql: string, params: SqlValue[] = []): { changes: number; lastInsertRowid: number | null } {
    const kind = classify(sql);
    try {
      const result = this.db.prepare(sql).run(...(params as SQLInputValue[]));
      if (kind === "schema") {
        const problem = keylessTable(this.db);
        if (problem) throw new SqlRefused(problem);
      }
      const changes = Number(result.changes);
      return { changes, lastInsertRowid: changes > 0 ? Number(result.lastInsertRowid) : null };
    } catch (error) {
      if (this.readOnly && /readonly/i.test((error as Error).message)) throw new SqlRefused(READ_ONLY_REFUSAL);
      throw error;
    }
  }

  query(sql: string, params: SqlValue[] = []): SqlRow[] {
    const kind = classify(sql);
    try {
      const rows = this.db.prepare(sql).all(...(params as SQLInputValue[])) as SqlRow[];
      if (kind === "schema") {
        const problem = keylessTable(this.db);
        if (problem) throw new SqlRefused(problem);
      }
      return rows.map(row => ({ ...row })) as SqlRow[];
    } catch (error) {
      if (this.readOnly && /readonly/i.test((error as Error).message)) throw new SqlRefused(READ_ONLY_REFUSAL);
      throw error;
    }
  }

  beginTransaction(): number {
    if (this.depth >= MAX_RIG_TRANSACTIONS) throw new Error(`Transactions nest ${MAX_RIG_TRANSACTIONS} deep at most`);
    this.db.exec(`savepoint _rig_sp_${++this.depth}`);
    return this.depth;
  }

  commitTransaction(depth?: number): void {
    if (!this.depth && depth === undefined) throw new Error("No transaction is open");
    if (depth !== undefined && (depth < 1 || depth !== this.depth)) throw new SqlRefused("ctx.sql: a transaction ended out of order");
    this.db.exec(`release _rig_sp_${this.depth--}`);
  }

  rollbackTransaction(depth?: number): void {
    if (!this.depth && depth === undefined) throw new Error("No transaction is open");
    const level = depth ?? this.depth;
    if (level < 1 || level > this.depth) throw new SqlRefused("ctx.sql: a transaction ended out of order");
    this.db.exec(`rollback to _rig_sp_${level}; release _rig_sp_${level}`);
    this.depth = level - 1;
  }

  commit(): void {
    if (!this.inEvent) return;
    if (this.depth > 0) {
      this.db.exec("rollback to _rig_sp_1; release _rig_sp_1");
      this.depth = 0;
    }
    this.db.exec("commit");
    this.inEvent = false;
    this.readOnly = false;
  }

  abort(): void {
    if (!this.inEvent) return;
    try { if (this.db.isTransaction) this.db.exec("rollback"); } catch {}
    try { this.db.exec("pragma query_only = off"); } catch {}
    this.depth = 0;
    this.inEvent = false;
    this.readOnly = false;
  }

  close(): void {
    this.abort();
    this.db.close();
  }
}

export const BOT = "btemplatetest0001";
/**
 * Where a rig keeps its bot's database: in memory, /dev/shm, when it has a gigabyte free (CI's runners give it half
 * their memory, scripts/sprite-test the pool's sprites 2 GB), else the temp dir. On a disk other tests are writing to,
 * a statement can wait a second for it, and the statement deadline is wall-clock (live's 1 s, DEFAULT_LIMITS): with the
 * disk busy, leveling's counts over 250,000 members, 5 ms of work, ran out of time.
 */
const RIG_DIR = (() => {
  try {
    const { bavail, bsize } = statfsSync("/dev/shm");
    if (bavail * bsize >= 2 ** 30) return "/dev/shm";
  } catch {
    // None (macOS).
  }
  return tmpdir();
})();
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
const permissionBits = (permissions: CommandPermission[]) => permissions.reduce((all, permission) => all | COMMAND_PERMISSION_BITS[permission], 0n);
/**
 * Who a module's page data and methods are tried as (`rig.pageAs`). `rights` is what camel says of them, `holds` what
 * Discord says they hold in `guild` (null: not in that server; "all": the server's owner). The two differ on purpose:
 * camel gives the bot's owner and editors "owner" in a server with no look at Discord, so an action that trusted it
 * would let the editor act. A read does go by it (they can read the bot's rows anyway), and by "manager" for Manage
 * Server: `run.calls` shows whether Discord was asked.
 */
export const PAGE_PEOPLE = {
  /** The bot's owner, who owns the server too. */
  owner: { user: { id: IDS.ada, name: "Ada" }, rights: "owner", guild: IDS.guildA, holds: "all" },
  /** Someone with Manage Server who has nothing to do with the bot. */
  manager: { user: { id: IDS.bo, name: "Bo" }, rights: "manager", guild: IDS.guildA, holds: ["manageServer"] },
  /** Staff without Manage Server: they kick, ban, time out and delete. To camel they are a member like any other. */
  staff: { user: { id: "300000000000000004", name: "Dee" }, rights: "member", guild: IDS.guildA, holds: ["kick", "ban", "timeout", "manageMessages"] },
  /** A plain member. */
  member: { user: { id: IDS.cy, name: "Cy" }, rights: "member", guild: IDS.guildA, holds: [] },
  /** An editor of the bot who isn't in the server: camel still calls them "owner" there. */
  editor: { user: { id: "300000000000000005", name: "Eve" }, rights: "owner", guild: IDS.guildA, holds: null },
  /** Someone with Manage Server in the second server only: what they send may name the first server's rows. */
  otherServer: { user: { id: "300000000000000006", name: "Flo" }, rights: "manager", guild: IDS.guildB, holds: ["manageServer"] },
} as const satisfies Record<string, { user: Person; rights: PageRights; guild: string; holds: "all" | readonly CommandPermission[] | null }>;
export type PagePerson = keyof typeof PAGE_PEOPLE;
/** Who camel says is calling a page's data or method, and from where (Ada, the owner, in guild A on the web by default). */
export type PageAs = { user?: Person; rights?: PageRights; guild?: string; guildName?: string; preview?: boolean };
const GUILD_NAMES: Record<string, string> = { [IDS.guildA]: "Guild A", [IDS.guildB]: "Guild B" };

/**
 * What a bot's bundled script may weigh (src/runtime/build.ts's 4 MB, whitespace stripped), and each module's share. A
 * bundle is compiled once per version and reused by every event, so a bigger script costs memory while the version runs
 * and a few tens of milliseconds at publish, not per event: these budgets are about the bot being readable, not about a
 * runtime wall.
 *
 * Core whole (every helper kept) is 160 KB at most. A module's own code (measured with every core helper kept on both
 * sides) aims for its tier in docs/templates/seams.md, which follows how common its kind is (tier 1 160 KB, tier 2
 * 128 KB, tier 3 96 KB): `target`. Every must-have is built, so a module's ceiling is 240 KB, and moderation, the
 * flagship, has 320 KB (`module`); trivia's question bank is data on top. What binds is the commonest all-in-one
 * (ALL_IN_ONE), which must leave 512 KB of the limit for the bot's own code (`ownCode`).
 *
 * Bundles are whitespace-stripped since 2026-11-18 (Builds.bundleMapped), about a fifth smaller, so these are 0.8 of the
 * budgets before (core 200 KB; tiers 200/160/120 KB; ceiling 300 KB; moderation 400 KB): a module holds the same code,
 * and the room stripping frees goes to the all-in-one. The question bank is data, which stripping barely shrinks.
 */
const KB = 1024;
const TIER = { 1: 160 * KB, 2: 128 * KB, 3: 96 * KB } as const;
const TIERS: Record<string, keyof typeof TIER> = {
  moderation: 1, welcome: 1, leveling: 1, tickets: 1, character: 1, roblox: 1, helpdesk: 1, applications: 1,
  verification: 2, economy: 2, trivia: 2, voice: 2, announce: 2, events: 2,
};
/** Data a module ships beside its code (trivia's question bank), allowed on top of its ceiling. */
const DATA: Record<string, number> = { trivia: 200 * KB };
/** The flagship: moderation, a quarter of all published bots, built to the fullest spec (2026-10-29). */
// Moderation keeps the extra room its fullest spec needs; the others are at the default, which now covers them.
const FLAGSHIP: Record<string, number> = { moderation: 320 * KB };
export const BUNDLE_BUDGET = {
  limit: BUNDLE_LIMITS.scriptBytes, core: 160 * KB, ownCode: 512 * KB,
  /** The most a module's own code may weigh: every must-have is built. */
  module: (id: string) => (FLAGSHIP[id] ?? 240 * KB) + (DATA[id] ?? 0),
  /** What it aims for: its tier, which critics hold it to when they look for code that's overbuilt. */
  target: (id: string) => FLAGSHIP[id] ?? TIER[TIERS[id] ?? 3],
} as const;
/** The commonest all-in-one: what most community bots combine (those of them built so far are checked together). */
// Without economy: Discord caps a bot at 25 modals, and these eight modules come to 26 (economy adds two, the item and the
// job forms). A bot can have the commonest six and the newer modules, not all of everything, which is what this list is for.
export const ALL_IN_ONE = ["moderation", "welcome", "leveling", "tickets", "verification", "giveaways", "character"] as const;

/**
 * What a module's dashboard page may ask of a bot. A bot has 32 page data and 32 page methods in all
 * (src/shared/bot-ui.ts), its owner's own among them, and a bot over that can't be published. So a module has 4 data
 * and 5 methods at most, and the commonest all-in-one 24 of each together, which leaves the bot's own pages 8.
 */
export const PAGE_BUDGET = { data: 4, methods: 5, allInOne: 24, limit: PAGE_LIMITS.items } as const;
/**
 * Moderation, the flagship, takes the five data and seven methods its dashboard was designed with (plan A.2): every
 * card's action is a method there. It still counts in the all-in-one's 24 of each. (Proposed with the dashboard, for
 * the lead to take or to trade for merged handlers.)
 */
const PAGE_FLAGSHIP: Readonly<Record<string, { data: number; methods: number }>> = { moderation: { data: 5, methods: 7 } };

/** What is over PAGE_BUDGET: each module alone, and `together` added up. `ui` is by module id (currentUi's answer). */
export function pageBudgetProblems(ui: Readonly<Record<string, { data: object; methods: object }>>, together: readonly string[] = ALL_IN_ONE): string[] {
  const problems: string[] = [];
  for (const kind of ["data", "methods"] as const) {
    let sum = 0;
    for (const [id, module] of Object.entries(ui)) {
      const count = Object.keys(module[kind]).length;
      const most = PAGE_FLAGSHIP[id]?.[kind] ?? PAGE_BUDGET[kind];
      if (count > most) problems.push(`${id} has ${count} page ${kind}: a module has ${most} at most`);
      if (together.includes(id)) sum += count;
    }
    if (sum > PAGE_BUDGET.allInOne) {
      problems.push(`${together.join(", ")} have ${sum} page ${kind} together: ${PAGE_BUDGET.allInOne} at most, so the bot's own pages keep ${PAGE_BUDGET.limit - PAGE_BUDGET.allInOne} of a bot's ${PAGE_BUDGET.limit}`);
    }
  }
  return problems;
}

/** A composed bot's bundled script, in bytes, and its share of the limit: for budgets and the all-in-one combos. */
export async function bundleSize(from: string[] | Record<string, string>, pool: CodeExecutor): Promise<{ bytes: number; share: number }> {
  const files = Array.isArray(from) ? (await assembleTemplate(from)).files : from;
  const code = codeOf(files);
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
  /** The bot's pages as the page compiler made them (camel's own Settings page when the bot has none). */
  pages?: PageTree[];
}

/**
 * checkBot, tried once more when the only problem is the typecheck hitting its own 15 s stop. That stop is real in
 * production, but a stalled CI runner reaches it on templates that a moment earlier took half as long, and a second
 * look separates a stalled machine from a template that genuinely got slower: the retried problem still fails the
 * caller's assertion. Any other problem is returned as it is.
 */
export async function checkBotClean(files: Record<string, string>, options: { pool: CodeExecutor; builds?: Builds }): Promise<Checked> {
  const deadlineOnly = (problems: string[]) => problems.length > 0 && problems.every(problem => /It ran past \d+ s:/.test(problem));
  const first = await checkBot(files, options);
  // A second look with more room: the product stops at 15 s, but four test files share a CI runner and there a 15 s
  // typecheck is the machine, not the template. Only a deadline-only result is retried, and it stays fast when the
  // machine is quiet, so a suite that assembles every entry does not spend a minute on each.
  return deadlineOnly(first.problems) ? checkBot(files, { ...options, wallMs: 60_000 }) : first;
}

/**
 * camel-builder's `check` of a bot's files: bundle and load (the manifest's checks), its pages through the page
 * compiler (ui/*.tsx against the manifest's `ui`, as src/api/bots.ts's bundle does), typecheck, then draft-lint.
 */
export async function checkBot(files: Record<string, string>, options: { pool: CodeExecutor; builds?: Builds; wallMs?: number }): Promise<Checked> {
  const code = codeOf(files);
  const builds = options.builds ?? new Builds({ workers: 1, ...(options.wallMs ? { wallMs: options.wallMs } : {}) });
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
  // The pages, as the real check compiles them: a problem fails the check, and its warnings are the builder's.
  const compiled = bundled ? compilePages(files, bundled.manifest) : undefined;
  if (compiled) problems.push(...compiled.problems.map(problem => `${problem.file}:${problem.line} ${problem.message}`));
  const warnings = bundled && compiled ? [...lintDraft(code, bundled.handlers), ...compiled.warnings, ...uiWarnings(bundled.manifest.ui)] : [];
  return {
    ok: problems.length === 0, problems, warnings, bundleBytes: bundled ? Buffer.byteLength(bundled.script) : 0,
    sourceBytes: Object.values(code).reduce((sum, text) => sum + Buffer.byteLength(text), 0),
    typecheckMs: { cold: cold.ms, warm: warm.ms },
    ...(bundled ? { manifest: bundled.manifest, handlers: bundled.handlers, script: bundled.script, commands: commandBudget(bundled.manifest) } : {}),
    ...(compiled ? { pages: compiled.pages } : {}),
  };
}

/**
 * Member methods (a page method with `needs: []`, which anyone in the server may call), acknowledged one by one: by
 * module id and the method's own name, the test that proves it touches only the caller's rows and this server's
 * ("tests/templates-events-page.test.ts: signup answers only for the caller"). The catalog check accepts uiWarnings'
 * member-method warning for exactly these and no other.
 */
// Each batch adds its module's entries.
export const MEMBER_METHODS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
  economy: { item: "tests/templates-economy-page-who.test.ts: economy_item touches only the caller's rows: a member's buy and use change their own wallet, items, log and request, never anyone else's, it takes no one else's id, and another server's item ids act on nothing" },
  giveaways: { entry: "tests/templates-giveaways-page-who.test.ts: giveaways_entry acts only for the person pressing: Join, Leave and Claim change only their own rows, and another server's numbers act on nothing" },
  trivia: { notify: "tests/templates-trivia-page-who.test.ts: trivia_notify, the one method members may call, changes only the presser's own notify flag in this server" },
  events: { signup: "tests/templates-events-page-who.test.ts: signup takes no member, user or guild, so it answers only for the caller, and changes nothing in a channel they can't see" },
};

/** uiWarnings' own warning for a member method, by the name compose gives it (`<module>_<method>`). */
export const memberMethodWarning = (module: string, method: string): string =>
  uiWarnings({ methods: { [`${module.replace(/-/g, "_")}_${method}`]: { access: "member" } } } as unknown as Parameters<typeof uiWarnings>[0])[0]!;

/** A check's warnings, less the member-method warning of each method `acknowledged` lists (MEMBER_METHODS). */
export function unacknowledged(warnings: readonly string[], acknowledged: Readonly<Record<string, Readonly<Record<string, string>>>> = MEMBER_METHODS): string[] {
  const allowed = new Set(Object.entries(acknowledged).flatMap(([module, methods]) => Object.keys(methods).map(method => memberMethodWarning(module, method))));
  return warnings.filter(warning => !allowed.has(warning));
}

/**
 * Channel and role picker Fields on module pages (`<Field type="channel">` or `type="role"`), acknowledged one by one:
 * by module id and the Field's name (a FieldList's cell as `rows[].channel`), the setting it saves. That is one of the
 * module's own setting keys, "core.staffRoles" (the server's staff roles, saved with core.setGeneral), or null when the
 * value isn't saved as a setting (a channel to post in once). A Field offers no more than its setting takes, so the
 * picker never lists what the save would refuse. The method still saves every id with core.checkSettingIn: the page
 * API checks a picker Field's value (pagePickerProblem in src/api/page-fields.ts) only for a method one of the bot's
 * pages offers, and a bot can have a module's methods without its page. The catalog check holds every module's page
 * to this list (pickerFieldProblems).
 */
// Each batch adds its module's entries. Moderation's page has no channel or role Field.
export const PICKER_FIELDS: Readonly<Record<string, Readonly<Record<string, string | null>>>> = {
  economy: {
    economy_logChannel: "logChannel", economy_requestChannel: "requestChannel", economy_noCoinChannels: "noCoinChannels",
    economy_casinoChannels: "casinoChannels", economy_role: null, economy_only_for: null,
  },
  giveaways: {
    giveaways_channel: "channel", giveaways_log_channel: "logChannel", giveaways_blocked_roles: "blockedRoles",
    giveaways_bonus_roles: "bonusRoles", giveaways_post_channel: null, giveaways_only_role: null,
  },
  leveling: {
    leveling_channel: "channel", leveling_ignoredChannels: "ignoredChannels", leveling_bonusRoles: "bonusRoles",
    leveling_ignoredRoles: "ignoredRoles", leveling_role: null,
  },
  trivia: { trivia_channels: "channels", trivia_dailyChannel: "dailyChannel" },
  tickets: {
    tickets_staffRoles: "staffRoles", tickets_logChannel: "logChannel", tickets_transcriptChannel: "transcriptChannel",
    tickets_team: null, tickets_channel: null, tickets_category: "category", tickets_blockedRole: "blockedRole",
    tickets_pingRole: "pingRole", tickets_faqChannel: "faqChannel",
  },
  applications: {
    applications_panelChannel: null, applications_reviewChannel: "reviewChannel", applications_reviewerRoles: "reviewerRoles",
    applications_pingRole: "pingRole", applications_blockedRoles: "blockedRoles", applications_announceChannel: "announceChannel",
    applications_gives: null, applications_takes: null, applications_needs: null, applications_reviewers: null, applications_reviewIn: null,
  },
  logs: {
    logs_logChannel: "logChannel", logs_messagesChannel: "messagesChannel", logs_logSkip: "logSkip",
    logs_joinsChannel: "joinsChannel", logs_rolesChannel: "rolesChannel", logs_serverChannel: "serverChannel",
  },
  verification: {
    verification_rulesChannel: "rulesChannel", verification_staffChannel: "staffChannel", verification_logChannel: "logChannel",
    verification_verifiedRole: "verifiedRole", verification_alsoGive: "alsoGive", verification_unverifiedRole: "unverifiedRole",
    verification_sendTo: "sendTo", verification_staffRoles: "core.staffRoles",
  },
  helpdesk: {
    helpdesk_channel: null, helpdesk_helpChannels: "helpChannels", helpdesk_staffChannel: "staffChannel", helpdesk_pingRole: "pingRole",
    helpdesk_staffRoles: "core.staffRoles",
  },
  character: { character_chatChannels: "chatChannels", character_quietChannels: "quietChannels" },
  roblox: {
    roblox_linkedRole: "linkedRole", roblox_logChannel: "logChannel", roblox_rankLog: "rankLog",
    roblox_gameChannel: "gameChannel", roblox_rankRoles: "rankRoles",
  },
  // streams_where and streams_ping pick one followed channel's own channel and role (a row, not a setting).
  streams: {
    streams_channel: "channel", streams_ping_role: "pingRole", streams_member_channel: "memberChannel",
    streams_where: null, streams_ping: null,
  },
  welcome: {
    welcome_channel: "channel", welcome_goodbye_channel: "goodbyeChannel", welcome_log_channel: "logChannel",
    welcome_roles: "autoRoles", welcome_bot_roles: "botRoles", welcome_agree_role: "agreeRole",
    "welcome_guide[].channel": "guide", welcome_post_channel: null,
  },
  announce: { announce_post_channel: "postChannel", announce_alert_channel: "alertChannel", announce_reminder_channel: "reminderChannel", announce_channel: null },
  counting: { counting_channel: "channel" },
  events: { events_event_channel: "eventChannel", events_alert_channel: "alertChannel", events_channel: null },
  voice: { voice_notes_channel: "notesChannel" },
};

/** A setting as pickerFieldProblems compares it: templates/lib/core/module.ts's Setting, its kinds as plain strings. */
export type PickerSetting = { kind: string; channelTypes?: readonly string[]; max?: number };
/** What a module declares that its picker Fields are held to: its settings, and `staff` (the server's staff roles). */
export type PickerModule = { settings?: Readonly<Record<string, PickerSetting>>; staff?: boolean };
/** The server's staff roles, core's General setting for a module with `staff: true` (templates/lib/core/compose.ts). */
const STAFF_ROLES: PickerSetting = { kind: "roles" };

/** A catalog module's settings and staff, from its default export, as src/templates/assemble.ts's moduleFacts reads it. */
export async function pickerModule(id: string): Promise<PickerModule> {
  return (await import(pathToFileURL(join(TEMPLATES, "lib", id, "index.ts")).href)).default as PickerModule;
}

/**
 * Every channel and role picker Field on a module's page (ui/<id>.tsx), each as the page API checks it for its method,
 * and each FieldList (type "list", its `max` the most rows), which pickerFieldProblems reads for its cells.
 */
export function pickerFieldsOf(pages: readonly PageTree[], module: string): PagePickerField[] {
  const page = pages.filter(tree => tree.id === module);
  return [...new Set(page.flatMap(tree => tree.methods))].flatMap(method => pagePickerFields(page, method))
    .filter(field => field.type === "channel" || field.type === "role" || field.type === "list");
}

/**
 * What is wrong between a module's picker Fields (pickerFieldsOf) and `listed` (PICKER_FIELDS): a Field it doesn't list,
 * an entry whose Field is gone, and for an entry with a setting a Field that takes another kind of setting, one id where
 * the setting takes a list or the other way, a bigger `max`, or a channel kind the setting doesn't take. A Field with no
 * channelTypes offers every kind but threads; a setting with none takes every kind. A FieldList's cell ("list[].key") is
 * one id a row, so it isn't `multiple`, its setting takes a list, and the FieldList's own `max` (its rows) is held to
 * the setting's. Each problem is one sentence.
 */
export function pickerFieldProblems(module: string, fields: readonly PagePickerField[], declared: PickerModule, listed: Readonly<Record<string, Readonly<Record<string, string | null>>>> = PICKER_FIELDS): string[] {
  const entries = listed[module] ?? {};
  const settings: Record<string, PickerSetting> = { ...declared.settings, ...(declared.staff ? { "core.staffRoles": STAFF_ROLES } : {}) };
  const problems = new Set<string>();
  const quoted = (kinds: readonly string[]) => `[${kinds.map(kind => `"${kind}"`).join(", ")}]`;
  const words = (kinds: readonly string[]) => kinds.length > 1 ? `${kinds.slice(0, -1).join(", ")} or ${kinds.at(-1)}` : kinds[0];
  const lists = new Map(fields.filter(field => field.type === "list").map(field => [field.name, field]));
  for (const field of fields) {
    if (field.type === "list") continue;
    const what = `${module}'s ${field.type} Field "${field.name}"`;
    if (!Object.hasOwn(entries, field.name)) {
      problems.add(`List ${what} in PICKER_FIELDS (tests/template-harness.ts) with the setting it saves, or null if it saves none.`);
      continue;
    }
    const key = entries[field.name];
    if (key === null || key === undefined) continue;
    const setting = Object.hasOwn(settings, key) ? settings[key] : undefined;
    if (!setting) {
      problems.add(`Match ${what} to one of ${module}'s settings in PICKER_FIELDS, since ${key === "core.staffRoles" ? `"core.staffRoles" is only there with staff: true` : `${module} has no setting "${key}"`}.`);
      continue;
    }
    const channels = setting.kind === "channel" || setting.kind === "channels", roles = setting.kind === "role" || setting.kind === "roles";
    if (field.type === "channel" ? !channels : !roles) {
      problems.add(`Match ${what} to a ${field.type} setting, since "${key}" takes ${channels ? "channels" : roles ? "roles" : `a ${setting.kind}`}.`);
      continue;
    }
    const many = setting.kind === "channels" || setting.kind === "roles";
    const most = Math.min(setting.max ?? 25, 25);
    if (field.list !== undefined) {
      if (field.multiple) {
        problems.add(`Take multiple off ${what}, since a FieldList's cell is one ${field.type} a row.`);
        continue;
      }
      if (!many) {
        problems.add(`Match ${what} to a ${field.type} list setting, since a FieldList's cells save a list and "${key}" takes one.`);
        continue;
      }
      const rows = lists.get(field.list)?.max ?? 25;
      if (rows > most) problems.add(`Give ${module}'s FieldList "${field.list}" max={${most}} or less, since "${key}" takes ${most} at most.`);
    } else if (field.multiple !== many) {
      problems.add(many ? `Give ${what} multiple, since "${key}" takes a list.` : `Take multiple off ${what}, since "${key}" takes one.`);
      continue;
    } else if (many && field.max > most) problems.add(`Give ${what} max={${most}} or less, since "${key}" takes ${most} at most.`);
    if (!channels) continue;
    const offers: readonly string[] = field.channelTypes ?? CONFIG_CHANNEL_KINDS;
    const takes = setting.channelTypes?.length ? setting.channelTypes : null;
    const extra = takes ? offers.filter(kind => !takes.includes(kind)) : [];
    if (takes && extra.length) {
      const keep = offers.filter(kind => takes.includes(kind));
      problems.add(`Write channelTypes={${quoted(keep.length ? keep : takes)}} or fewer on ${what}, since "${key}" doesn't take ${words(extra)}.`);
    }
  }
  const found = new Set(fields.filter(field => field.type !== "list").map(field => field.name));
  for (const name of Object.keys(entries)) {
    if (!found.has(name)) problems.add(`Take "${name}" out of ${module}'s PICKER_FIELDS, since its page has no channel or role Field of that name.`);
  }
  return [...problems];
}

/**
 * The typecheck wall time a template must stay under, in a warm worker, at most: the real check stops at 15 s, on 2
 * workers a node shares. Both budgets keep close to 2x headroom under that stop: on a shared CI runner the same
 * template measured 4.2 s and 4.5 s in two runs against the old 4 s limit (2026-11-01), which is the runner, not the
 * template. What these catch is a template that got many times slower, not the last few hundred ms.
 */
// Three times as much on CI: four test files share a runner there, and the same template measured 4.2 s against a 4 s
// limit on 2026-11-01. What these catch is a template that got many times slower, not a busy machine.
const CI_SLACK = process.env.CI ? 3 : 1;
export const TYPECHECK_WARM_MS = 6_000 * CI_SLACK;
export const TYPECHECK_COLD_MS = 12_000 * CI_SLACK;

/** One `ctx.agent(key, name).send(text, options)`: which agent, the conversation's key, the turn's id. */
export interface AgentSend { name: string | null; key: string; text: string; options: AgentSendOptions; turn: string; guild: string | null; channel: string | null }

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

export type Person = { id: string; name: string };
/** Where an event happens and who does it (Ada in guild A's #general by default). */
type At = { guild?: string; channel?: string; user?: Person };

/**
 * A bot from templates, running event by event. Its time is real (bot code reads Date.now()); a timer's alarm is fired
 * by hand (`alarm()`), at the time it was set for, as a preview's test channel fires one.
 */
export class TemplateRig {
  version: BotVersion;
  /** ctx.commandPrefix for each run: empty for an own app, or the shared app's bot name. */
  commandPrefix = "";
  readonly pool: CodeExecutor;
  /** Alarms and schedules the bot set, by name: when (epoch ms) or its spec. */
  readonly alarms = new Map<string, number>();
  readonly runs: Run[] = [];
  /** Roles people hold in the test servers (the bot's addRole and removeRole change them). */
  readonly roles = new Map<string, Set<string>>();
  /** Override the app's role for hierarchy checks; undefined uses the preview role. */
  botRole: { id: string; name: string; position: number } | null | undefined;
  /** Errors Discord gives a send to these channels, as camel-bots words them. */
  readonly refuse = new Map<string, string>();
  /** Errors Discord gives giving or taking these roles. */
  readonly refuseRoles = new Map<string, string>();
  /** Discord actions an event may make, as on the live host. Only a test that raises a module's own limit past it lifts this. */
  discordActionCap = 200;
  /** ctx.othersServer for the next events and page calls: someone else's server (reached by the public link, or a stranger's on an own app). False without a server, as live. */
  othersServer = false;
  /**
   * Errors any ctx.discord call throws, by method ("kick", "ban", "timeout", "deleteMessage", "addRole", "dm",
   * "createThread"…), or by method and one of its ids ("kick:<user>", "send:<channel>", "addRole:<role>"); and
   * "agent.send" for ctx.agent().send. As camel-bots words them: "slow down: …" is a cap, "Missing Permissions" a refusal.
   */
  readonly refusals = new Map<string, string | Error>();
  /** Every agent send, across runs. */
  readonly agentSends: AgentSend[] = [];
  /** Who is in which voice channel (ctx.voice.channelOf), and the calls the bot is in (ctx.voice.list), by server. */
  readonly inVoice = new Map<string, string>();
  readonly calls = new Map<string, { channel: string; speaks: boolean; since: number }>();
  /** What fetchMessages reads back from a channel or thread, oldest first (a ticket's messages, say). */
  readonly history = new Map<string, FetchedMessage[]>();
  /**
   * Roblox, Twitch and feeds: a test sets one, and every call goes to it instead of the platform (the fakes are
   * tests/templates-roblox-rig.ts and tests/templates-streams-rig.ts). Unset, the module's ctx call throws, as live does
   * where that platform isn't set up for the bot.
   */
  roblox?: RobloxHost;
  twitchApi?: TwitchHost;
  feedsApi?: Feeds;
  /**
   * What Discord says someone holds in a server, by "<guild>:<user>": the permissions memberPermissions answers, or
   * null for someone who isn't in it (fetchMember answers null too). Unset, the test server answers as a preview's
   * does (Ada everything). `pageAs` sets it for the person it calls as; change it between calls to try a role taken away.
   */
  readonly inServer = new Map<string, readonly CommandPermission[] | null>();
  /** People with no shared server: the live host cannot open a new DM to them. */
  readonly noSharedServer = new Set<string>();
  /** The bot's secrets by name (ctx.secrets holds a stand-in for each): empty, so a module that reads one sees none. */
  readonly secrets = new Set<string>();
  /** Every ctx.fetch the bot made, in order: what it asked, so a test can see it never reached the network. */
  readonly fetches: Array<{ url: string; method: string }> = [];
  ai: BotHost["ai"] = async request => ({ text: `echo: ${request.prompt ?? ""}` });
  decide: BotHost["decide"] = async request => {
    const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: 0.01 }])) });
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  private readonly db: RigDatabase;
  private readonly serverDbs = new Map<string, RigDatabase>();
  private readonly otherAlarms = new Map<string, Map<string, number>>();
  private readonly dir: string;
  private readonly sent = new Set<string>();
  private readonly layouts = new Set<string>();
  private next = 900000000000000000n;

  private constructor(version: BotVersion, pool: CodeExecutor) {
    this.version = version;
    this.pool = pool;
    this.dir = mkdtempSync(join(RIG_DIR, "camel-template-rig-"));
    this.db = new RigDatabase(join(this.dir, "bot.sqlite"));
  }

  /** A bot from catalog ids (or its files), bundled once. */
  static async start(from: string[] | Record<string, string>, pool: CodeExecutor): Promise<TemplateRig> {
    const files = Array.isArray(from) ? (await assembleTemplate(from)).files : from;
    const code = codeOf(files);
    const { script, sourceMap, manifest } = await bundleBot(code, "bot.ts", { pool });
    return new TemplateRig({ bot: BOT, version: 1, script, sourceMap, manifest, createdAt: 0 }, pool);
  }

  /** Run new code against the same database (a new version of the bot, released). */
  async update(files: Record<string, string>): Promise<void> {
    const code = codeOf(files);
    const { script, sourceMap, manifest } = await bundleBot(code, "bot.ts", { pool: this.pool });
    this.version = { ...this.version, version: this.version.version + 1, script, sourceMap, manifest };
  }

  close() {
    this.db.close();
    for (const db of this.serverDbs.values()) db.close();
    rmSync(this.dir, { recursive: true, force: true });
  }

  private id(): string {
    return String(++this.next);
  }

  /** A message (Ada's in #general). With the manifest's messageEvents "addressed", one not addressed isn't delivered. */
  message(content: string, options: At & { fromBot?: true; forOtherBot?: true; mentionsBot?: boolean; replyTo?: string; parent?: string; mentionsEveryone?: true } = {}): Promise<Run> {
    const user = options.user ?? { id: IDS.ada, name: "Ada" };
    if (this.version.manifest.messageEvents === "addressed" && !options.mentionsBot) return Promise.resolve(this.skipped("not_delivered", "messageEvents \"addressed\": camel delivers only messages addressed to the bot"));
    return this.run({
      kind: "message", bot: BOT, guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.general, user, at: Date.now(),
      ...(options.parent ? { parent: options.parent } : {}),
      message: {
        id: this.id(), content, mentionsBot: options.mentionsBot ?? false, ...(options.replyTo ? { replyTo: options.replyTo } : {}),
        ...(options.forOtherBot ? { forOtherBot: true } : {}), ...(options.fromBot ? { fromBot: { depth: 1 } } : {}),
        ...(options.mentionsEveryone ? { mentionsEveryone: true } : {}),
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
      const bits = permissionBits(at.permissions ?? []);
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

  /** A click or form submit: Ada has every permission, Bo/Cy none; explicit `permissions: undefined` omits the field. */
  click(customId: string, options: { messageId?: string; values?: string[]; modal?: string; fields?: Record<string, string>; selected?: Record<string, string[]>; guild?: string; channel?: string; user?: Person; permissions?: CommandPermission[] } = {}): Promise<Run> {
    const user = options.user ?? { id: IDS.ada, name: "Ada" };
    const permissions = Object.hasOwn(options, "permissions") ? options.permissions
      : interactionPermissions(String(permissionBits(user.id === OWNER ? ["administrator"] : [])));
    return this.run({
      kind: "interaction", bot: BOT, guild: options.guild ?? IDS.guildA, channel: options.channel ?? IDS.general, user, at: Date.now(),
      ...(permissions !== undefined ? { permissions } : {}),
      customId, interaction: { id: this.id(), token: "rig" }, ...(options.messageId ? { message: { id: options.messageId } } : {}),
      ...(options.values ? { values: options.values } : {}), ...(options.modal ? { modal: options.modal } : {}), ...(options.fields ? { fields: options.fields } : {}),
      ...(options.selected ? { selected: options.selected } : {}),
    } as BotEvent);
  }

  /**
   * An agent's turn ending, as its `agent` event: `key` the conversation (the last send's when left out), `text` the
   * answer. `name` defaults to the agent of the last send for that key; the event's place is that send's.
   */
  agent(reply: { key?: string; text?: string; name?: string; phase?: "done" | "error"; error?: { code: "budget" | "service" | "failed" | "stopped"; message: string; limit?: "day" | "turn" }; data?: Record<string, string>; stopped?: "time" | "budget"; stoppedBy?: "day" | "turn"; messages?: string[] } & At = {}): Promise<Run> {
    const send = [...this.agentSends].reverse().find(found => reply.key === undefined || found.key === reply.key);
    const name = reply.name ?? send?.name ?? Object.keys(this.version.manifest.agents ?? {})[0] ?? "agent";
    return this.run({
      kind: "agent", bot: BOT, at: Date.now(), guild: reply.guild ?? send?.guild ?? (send ? null : IDS.guildA), channel: reply.channel ?? send?.channel ?? IDS.general, user: reply.user ?? send?.options.user ?? null,
      agent: { name, key: reply.key ?? send?.key ?? "rig" }, turn: send?.turn ?? "turn-0", phase: reply.phase ?? (reply.error ? "error" : "done"),
      text: reply.text ?? "", messages: reply.messages ?? [], data: reply.data ?? send?.options.data ?? {},
      ...(reply.error ? { error: reply.error } : {}), ...(reply.stopped ? { stopped: reply.stopped } : {}), ...(reply.stoppedBy ? { stoppedBy: reply.stoppedBy } : {}),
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

  /**
   * One of the bot's page data or methods (`ui.data[name]`, `ui.methods[name]`), called as camel calls it for a page:
   * `outcome.result` is what it returned. `as` is camel's own record of who is calling and where (Ada, the owner, in
   * guild A by default), which the page can't set; `args` are what the page sent. A call camel-bots turns away itself
   * (no such handler, an argument the handler doesn't declare, a member calling managers' data) fails with reason
   * "request" before any bot code; one the bot's code refuses fails with reason "code". Data runs read-only, as live.
   */
  page(op: "data" | "method", name: string, args: Record<string, unknown> = {}, as: PageAs = {}): Promise<Run> {
    const guild = as.guild ?? IDS.guildA;
    return this.run(pageEvent(
      { bot: BOT, op, name, args, callId: `rig-page-${this.id()}` },
      { user: as.user ?? { id: IDS.ada, name: "Ada" }, rights: as.rights ?? "owner", guild: { id: guild, name: as.guildName ?? GUILD_NAMES[guild] ?? "A server" }, surface: "web", preview: as.preview === true },
    ));
  }

  /**
   * `page`, as one of PAGE_PEOPLE: camel's rights for them, and what Discord says they hold in their server (`inServer`).
   * `as` overrides either (the staff person with "owner" rights is an editor of the bot who is staff in the server).
   */
  pageAs(who: PagePerson, op: "data" | "method", name: string, args: Record<string, unknown> = {}, as: PageAs = {}): Promise<Run> {
    const person = PAGE_PEOPLE[who];
    const guild = as.guild ?? person.guild;
    const key = `${guild}:${person.user.id}`;
    if (person.holds !== "all" && !this.inServer.has(key)) this.inServer.set(key, person.holds);
    return this.page(op, name, args, { user: person.user, rights: person.rights, ...as, guild });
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
  schedule(name: string, guild: string | null = IDS.guildA): Promise<Run> {
    const now = Date.now();
    return this.run({ kind: "schedule", bot: BOT, name, at: now, guild, channel: null, user: null, scheduledAt: now, firedAt: now } as BotEvent);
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

  /**
   * A Twitch channel the bot hears going live or offline (its `twitch` handler): the stream's `id` and `startedAt` as
   * Twitch gives them (the same id twice is one stream), its title, game and type when Twitch had them.
   */
  twitch(action: "online" | "offline", login: string, stream: { id?: string; startedAt?: number; name?: string; title?: string; game?: string; type?: string; avatar?: string } = {}): Promise<Run> {
    const now = Date.now();
    return this.run({
      kind: "twitch", bot: BOT, at: now, guild: null, channel: null, user: null, action,
      streamer: { id: `tw-${login}`, login, name: stream.name ?? login, url: `https://www.twitch.tv/${login}`, ...(stream.avatar ? { avatar: stream.avatar } : {}) },
      ...(action === "online" ? { stream: { id: stream.id ?? `st-${login}-${now}`, type: stream.type ?? "live", startedAt: stream.startedAt ?? now, thumbnail: `https://static-cdn.jtvnw.net/previews-ttv/live_user_${login}-1280x720.jpg`, ...(stream.title ? { title: stream.title } : {}), ...(stream.game ? { game: stream.game } : {}) } } : {}),
    } as BotEvent);
  }

  /** A new item in a feed the bot watches (its `feed` handler): `published` as the feed gave it (ISO-8601), an author's name. */
  feed(url: string, item: { title: string; link: string; id?: string; summary?: string; image?: string; published?: string; author?: string | null }, name?: string): Promise<Run> {
    return this.run({
      kind: "feed", bot: BOT, at: Date.now(), guild: null, channel: null, user: null, feed: { url, ...(name ? { name } : {}) },
      item: { id: item.id ?? item.link, title: item.title, link: item.link, published: item.published ?? new Date().toISOString(), author: item.author ?? null, summary: item.summary ?? "", ...(item.image ? { image: item.image } : {}) },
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
  async alarm(name = "core:timer", guild: string | null = IDS.guildA): Promise<Run | undefined> {
    const alarms = this.alarmsFor(guild);
    const when = alarms.get(name);
    if (when === undefined) return undefined;
    alarms.delete(name);
    return this.run({ kind: "schedule", bot: BOT, name, at: Date.now(), guild, channel: null, user: null, once: true, scheduledAt: when, firedAt: Date.now() } as BotEvent);
  }

  private alarmsFor(guild: string | null): Map<string, number> {
    if (this.version.manifest.storage !== "server" || guild === IDS.guildA) return this.alarms;
    const key = guild ?? "shared";
    let alarms = this.otherAlarms.get(key);
    if (!alarms) { alarms = new Map(); this.otherAlarms.set(key, alarms); }
    return alarms;
  }

  private store(guild: string | null): RigDatabase {
    if (this.version.manifest.storage !== "server" || !guild) return this.db;
    let db = this.serverDbs.get(guild);
    if (!db) {
      db = new RigDatabase(join(this.dir, `server-${guild}.sqlite`));
      this.serverDbs.set(guild, db);
    }
    return db;
  }

  /** Read one server's database, or the deliberate shared store with null. */
  queryIn<T = SqlRow>(guild: string | null, sql: string, ...params: SqlValue[]): T[] {
    const db = this.store(guild);
    db.begin();
    try { return db.query(sql, params) as T[]; } finally { db.abort(); }
  }

  /** Read the bot's database between events. */
  query<T = SqlRow>(sql: string, ...params: SqlValue[]): T[] {
    return this.queryIn<T>(IDS.guildA, sql, ...params);
  }

  /** Change the bot's database between events (a test moving time on). */
  exec(sql: string, ...params: SqlValue[]): void { this.execIn(IDS.guildA, sql, ...params); }

  execIn(guild: string | null, sql: string, ...params: SqlValue[]): void {
    const db = this.store(guild);
    db.begin();
    db.exec(sql, params);
    this.commit(db);
  }

  private commit(db: RigDatabase) {
    db.commit();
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
    const botRole = this.botRole, inServer = this.inServer, noSharedServer = this.noSharedServer;
    // The live host counts reads too, and shares the 200 actions across all work in this event.
    let discordActions = 0;
    const uncounted = new Set(["keep", "takeResponse", "authorizeLink", "progress", "finalize"]);
    const actionCap = () => this.discordActionCap;
    const discord = new Proxy(recording, {
      get(target, property) {
        const value = Reflect.get(target, property);
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          calls.push({ method: String(property), args });
          if (!uncounted.has(String(property)) && ++discordActions > actionCap()) {
            throw new Error("a handler can make at most 200 Discord actions per event");
          }
          if (property === "dm" && noSharedServer.has(String(args[0]))) throw new Error("that user isn't a member of any server this bot is added to: a bot DMs only its servers' members");
          const refusal = refusalFor(String(property), args);
          if (refusal) throw typeof refusal === "string" ? new Error(refusal) : refusal;
          if (property === "botRole" && botRole !== undefined) return botRole;
          const held = property === "memberPermissions" || property === "fetchMember" ? inServer.get(`${args[0]}:${args[1]}`) : undefined;
          if (held !== undefined) {
            // The host's own checks (the manifest's flag, the ids) still run; only what Discord would say is the test's.
            const answer = await value.apply(target, args);
            return held === null ? null : property === "memberPermissions" ? [...held] : answer;
          }
          return value.apply(target, args);
        };
      },
    });
    const agentSends = this.agentSends, inVoice = this.inVoice, inCalls = this.calls;
    let turns = this.agentSends.length;
    const db = this.store(event.guild);
    const shared = this.db;
    const alarms = this.alarmsFor(event.guild);
    const host: BotHost = {
      commandPrefix: async () => this.commandPrefix,
      othersServer: async () => this.othersServer && !!event.guild,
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
      shared: { sql: {
        exec: async (statement, params) => { sql.push(statement); return shared.exec(statement, params); },
        query: async (statement, params) => { sql.push(statement); return shared.query(statement, params); },
        begin: async () => shared.beginTransaction(),
        commit: async depth => shared.commitTransaction(depth),
        rollback: async depth => shared.rollbackTransaction(depth),
      } },
      // Nothing here reaches the network: a fetch answers 404, and is kept for a test to read (`fetches`).
      fetch: async (url, init) => { this.fetches.push({ url, method: init?.method ?? "GET" }); return { status: 404, headers: {}, body: "" }; },
      ...(this.roblox ? { roblox: this.roblox } : {}),
      ...(this.twitchApi ? { twitch: this.twitchApi } : {}),
      ...(this.feedsApi ? { feeds: this.feedsApi } : {}),
      secrets: {
        names: async () => [...this.secrets],
        values: async names => Object.fromEntries(names.filter(name => this.secrets.has(name)).map(name => [name, `value of ${name}`])),
      },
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
          if (refusal) throw typeof refusal === "string" ? new Error(refusal) : refusal;
          const send = { name, key, text, options, turn: `turn-${++turns}`, guild: event.guild, channel: event.channel };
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
    // Global events use the same SQL host for both views, matching EventStores.
    if (shared === db) host.shared = { sql: host.sql };
    // Both stores enforce read-only page data calls, just as the live host does.
    const readOnly = event.kind === "page" && event.op === "data";
    db.begin(readOnly);
    if (shared !== db) shared.begin(readOnly);
    const outcome = await runEvent({ version: this.version, event, host, pool: this.pool });
    if (outcome.ok && !readOnly) { this.commit(db); if (shared !== db) this.commit(shared); }
    else { db.abort(); if (shared !== db) shared.abort(); }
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
