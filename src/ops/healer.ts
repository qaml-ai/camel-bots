import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Db } from "../db.ts";
import type { BotHost, BotManifest, Json } from "../types.ts";
import type { Ai } from "../app/ai.ts";
import type { RequestRecord } from "../app/camelrun.ts";
import { HEAL_SCHEMA_INSTRUCTIONS } from "../api/bot-workers.ts";
import type { CodeExecutor } from "../runtime/index.ts";
import { SqliteWorkers } from "../storage/index.ts";
import { clip, opsEvent, redactSecrets } from "./events.ts";
import { healCandidates, type HealCandidate } from "./heal.ts";
import { replayEvents } from "./heal-replay.ts";
import { HEAL_LIMITS, diffFiles, healDiffReason, failureSignature, healVerdict, type DiffStats, type HealLimits, type HealMode, type HealState, type ReplayResults, type ReplayRun } from "./heal-verdict.ts";

/**
 * Self-healing bots, phase 1 in shadow mode (docs/operations/self-heal.md). Each watcher round on the lease's node
 * (`round`), while HEAL_MODE is `shadow`: the eligible candidates (healCandidates: the classes attempted, 2+ failures,
 * the owner idle 30 min, no breaker in 7 days, failing on the live version), at most one attempt per bot a day and one
 * per failure signature ever, within $0.50 an attempt and $20 a day across all of them. An attempt:
 *
 * 1. copies the live version's sources into a scratch camelRun volume, and mounts it at /bot of the bot's heal worker:
 *    the bot's worker as camel-builder hands it tasks (its instructions and tools), but the team's agent, with only the
 *    tools that read and check (src/api/bot-workers.ts HEAL_TOOLS: `failures`, `logs`, `check`, versions; no save, no
 *    preview). The owner's draft is never touched;
 * 2. prompts it, briefly (healPrompt: what failed; `failures` has the rest), within the attempt's cap, and waits;
 * 3. reads the scratch copy back: the diff, `check`, and a light replay (src/ops/heal-replay.ts) of the captured failed
 *    events and up to 10 sampled successes on the live version and on the fix, for the verdict (healVerdict).
 *
 * Every attempt is a heal_attempts row: the prompt, the worker's answer, the diff, the check, the replay, the cost.
 * Shadow never releases or saves. In live mode, BuilderHealer prompts the owner's normal builder instead of running
 * these scratch steps; the normal builder handles verification, publishing and rollback.
 */
export interface HealerOptions {
  db: Db;
  /** Live mode uses the owner's normal builder; shadow retains the scratch worker. */
  builder?: { start(pick: HealPick): Promise<string | null>; reconcile(): Promise<void> };
  mode: HealMode;
  /** The team's Discord user ids (OPS_MCP_USERS): their bots are never attempted. */
  team?: string[];
  /** A version's sources (src/api/drafts.ts `version`), or null when they weren't recorded. */
  sources(bot: string, version: number): Promise<Record<string, string> | null>;
  /** A scratch camelRun repo/volume holding `files`: its id, its files as they are now, and its removal. */
  scratch(bot: string, attempt: string, files: Record<string, string>, version?: number): Promise<Scratch>;
  /** The bot's heal worker with `scratch` at /bot (BotWorkers.ensureHeal): its agent id. */
  worker(bot: string, scratch: { id: string }): Promise<string>;
  /** Start the worker's run (camelRun's prompt), and read it back. */
  prompt(agent: string, input: { text: string; requestId: string; spendUsd: number }): Promise<void>;
  request(agent: string, requestId: string): Promise<RequestRecord | null>;
  abort(agent: string): Promise<void>;
  /** Bundle sources (Bots.bundle): the script and manifest, or what is wrong. */
  bundle(files: Record<string, string>): Promise<{ ok: true; script: string; manifest: BotManifest } | { ok: false; problems: Problem[] }>;
  /** Check sources as `check` does (Bots.checkDraft): bundle and typecheck. */
  check(files: Record<string, string>): Promise<{ ok: boolean; problems: Problem[] }>;
  /** A copy of the bot's live database (Dispatcher.exportDatabase, read on its owner). */
  exportDatabase(bot: string): Promise<Uint8Array>;
  /** A copy of one server's database of a bot with per-server storage (Dispatcher.exportServerDatabase); null when that server has none. */
  exportServerDatabase?(bot: string, guild: string): Promise<Uint8Array | null>;
  /** ctx.ai for the replays, paid by the attempt (the team's); without it, ctx.ai fails in them. */
  ai?: Ai;
  /** The outbound policy's fetch, for a replay's GET and HEAD. */
  fetch?: (bot: string, url: string, init: Parameters<BotHost["fetch"]>[1]) => ReturnType<BotHost["fetch"]>;
  /** A bot's secrets, for its replays' fetches. */
  secrets?: (bot: string) => NonNullable<BotHost["secrets"]>;
  pool?: CodeExecutor;
  /** The replays' SQLite worker threads; by default one of the healer's own, started on its first replay. */
  workers?: SqliteWorkers;
  limits?: Partial<HealLimits>;
  /** This node, in the attempts' events. */
  node?: string;
}

type Problem = { file?: string; line?: number; message: string };
export interface Scratch { id: string; files(): Promise<Record<string, string>>; remove(): Promise<void> }

/** What one attempt ended as, as its row keeps it. */
export interface AttemptOutcome {
  state: Exclude<HealState, "attempted">;
  reason: string;
  costUsd: number;
  summary?: string;
  diff?: DiffStats;
  checkOk?: boolean;
  replay?: Partial<ReplayResults> & { check?: string[]; data?: "copy" | "empty"; notes: string[] };
}

/** An eligible candidate with its failure's signature. */
export interface HealPick { candidate: HealCandidate; signature: string }

/**
 * The candidates an attempt is made on this round, in their order (healCandidates': most failures first): eligible,
 * a signature not tried before (`tried`: bot and signature), a bot not attempted in 24 hours (`recentBots`), at most
 * `perRound`. A pure function.
 */
export function pickCandidates(candidates: HealCandidate[], tried: Set<string>, recentBots: Set<string>, perRound: number = HEAL_LIMITS.perRound): HealPick[] {
  const picked: HealPick[] = [];
  const bots = new Set(recentBots);
  for (const candidate of candidates) {
    if (picked.length >= perRound) break;
    if (!candidate.eligible || bots.has(candidate.bot)) continue;
    // Candidates already contain the same redacted, clipped example used by healSignature.
    const signature = failureSignature(candidate.bot, candidate.kind, candidate.example);
    if (tried.has(`${candidate.bot}\n${signature}`)) continue;
    bots.add(candidate.bot);
    picked.push({ candidate, signature });
  }
  return picked;
}

/** Whether a whole attempt's cap still fits under the day's: `spentToday` is what attempts spent this UTC day. */
export const dayHasRoom = (spentToday: number, limits: Pick<HealLimits, "attemptUsd" | "dailyUsd"> = HEAL_LIMITS) => spentToday + limits.attemptUsd <= limits.dailyUsd + 1e-9;

/**
 * What the heal worker is told: which bot, that /bot is a scratch copy of the live version, what failed (one line), and
 * to read the rest with `failures`; to fix only that, check it, and leave it in /bot.
 */
export function healPrompt(candidate: Pick<HealCandidate, "name" | "bot" | "version" | "kind" | "count" | "example">): string {
  const name = candidate.name ?? candidate.bot;
  return [
    `Your bot: ${name} (pass bot: "${name}"). This task is from camelBots' self-healing, not from a person: nobody will answer questions.`,
    `/bot holds a fresh scratch copy of its live version, v${candidate.version}, not its draft (earlier attempts in your history worked on other copies). These events keep failing on it (${candidate.count} times, ${candidate.kind}): ${candidate.example}`,
    ...(candidate.kind === "state:sql_schema" ? [HEAL_SCHEMA_INSTRUCTIONS] : []),
    `Read them with \`failures\` (their errors and inputs), and \`logs\` if it helps. Fix the code in /bot so those events work, and change nothing else: no new features, no refactors, no manifest changes, and leave NOTES.md as it is. Run \`check\` until it passes. You can't save or preview: leave the fix in /bot. Answer in one sentence: what you changed, or why the code can't fix it.`,
  ].join("\n\n");
}

/** What an attempt has spent, and what is left of its cap. */
export class Meter {
  spent = 0;
  readonly cap: number;
  constructor(cap: number) { this.cap = cap; }
  add(usd: number) { if (usd > 0) this.spent += usd; }
  get left() { return Math.max(0, this.cap - this.spent); }
  get over() { return this.spent >= this.cap - 1e-6; }
}

/** A replay run as kept: the error's first line scrubbed of secrets. */
const kept = (runs: ReplayRun[]) => runs.map(run => run.error ? { ...run, error: clip(redactSecrets(run.error), 300) } : run);
/** A bot's code: its files but notes. */
const codeOf = (files: Record<string, string>) => Object.fromEntries(Object.entries(files).filter(([path]) => !path.endsWith(".md")));
const problemText = (problems: Problem[]) => problems.slice(0, 5).map(({ file, line, message }) => `${file ? `${file}${line ? `:${line}` : ""}: ` : ""}${message.split("\n")[0]}`);
const sleep = (ms: number, signal: AbortSignal) => new Promise<void>(resolve => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener("abort", () => { clearTimeout(timer); resolve(); }, { once: true });
});

export class Healer {
  private readonly options: HealerOptions;
  readonly limits: HealLimits;
  private readonly workers: SqliteWorkers;
  constructor(options: HealerOptions) {
    this.options = options;
    this.limits = { ...HEAL_LIMITS, ...options.limits };
    this.workers = options.workers ?? new SqliteWorkers({ size: 1, dedicated: 0 });
  }

  /** Stop the replays' SQLite worker (its own, when it made one). */
  async close() { if (!this.options.workers) await this.workers.close(); }

  /** One round: nothing with HEAL_MODE off; else the picked candidates' attempts, one after another. */
  async round(signal: AbortSignal = new AbortController().signal): Promise<{ mode: HealMode; attempted: number; skipped?: string }> {
    const { db, mode } = this.options;
    if (mode === "off") return { mode, attempted: 0, skipped: "off" };
    if (mode === "on") await this.options.builder?.reconcile();
    const spentToday = mode === "shadow" ? await this.spentToday() : 0;
    if (mode === "shadow" && !dayHasRoom(spentToday, this.limits)) return { mode, attempted: 0, skipped: `the day's $${this.limits.dailyUsd} is spent ($${spentToday.toFixed(2)})` };
    const { candidates } = await healCandidates(db, this.limits.sinceHours * 3600, this.options.team ?? []);
    const eligible = candidates.filter(candidate => candidate.eligible);
    if (!eligible.length) return { mode, attempted: 0, skipped: "no eligible candidates" };
    const { rows } = await db.query(`
      select bot, signature, started_at > now() - interval '24 hours'
        and ($2 <> 'on' or version = (select version from bot_releases r where r.bot = heal_attempts.bot)) as recent
      from heal_attempts where bot = any($1) and mode = $2`, [[...new Set(eligible.map(candidate => candidate.bot))], mode]);
    const tried = new Set((mode === "on" ? [] : rows).map(row => `${row.bot}\n${row.signature}`));
    const recent = new Set(rows.filter(row => row.recent).map(row => row.bot as string));
    let attempted = 0;
    for (const pick of pickCandidates(eligible, tried, recent, mode === "on" ? eligible.length : this.limits.perRound)) {
      if (signal.aborted || attempted >= this.limits.perRound || (mode === "shadow" && !dayHasRoom(await this.spentToday(), this.limits))) break;
      if (await this.attempt(pick, signal)) attempted++;
    }
    return { mode, attempted };
  }

  private async spentToday(): Promise<number> {
    const { rows: [row] } = await this.options.db.query(`
      select coalesce(sum(cost_usd), 0)::float8 as usd from heal_attempts where mode = 'shadow' and started_at >= (now() at time zone 'utc')::date at time zone 'utc'`);
    return Number(row.usd);
  }

  /**
   * One attempt, recorded: its row is claimed first (bot and signature are unique, so a second node or round makes
   * none), then it runs and its outcome is kept. The row's id, or null when it was already tried (or a drain stopped it:
   * then its row goes, so a later round tries again).
   */
  async attempt({ candidate, signature }: HealPick, signal: AbortSignal): Promise<string | null> {
    if (this.options.mode === "on") {
      if (!this.options.builder) throw new Error("Live healing needs the owner builder");
      return this.options.builder.start({ candidate, signature });
    }
    const { db } = this.options;
    const prompt = healPrompt(candidate);
    const { rows: [row] } = await db.query(`
      insert into heal_attempts (bot, version, class, kind, signature, mode, event_ids, prompt) values ($1, $2, $3, $4, $5, $6, $7::bigint[], $8)
      on conflict (bot, signature, mode) do nothing returning id::text`,
      [candidate.bot, candidate.version, candidate.class, candidate.kind, signature, this.options.mode === "shadow" ? "shadow" : "on", candidate.eventIds, prompt]);
    if (!row) return null;
    const id = row.id as string;
    const started = Date.now();
    const subject = { attempt: id, version: candidate.version, kind: candidate.kind, mode: this.options.mode };
    console.log(JSON.stringify({ type: "heal_attempted", bot: candidate.bot, ...subject }));
    await opsEvent(db, "heal_attempted", candidate.bot, subject, this.options.node ?? null);
    const meter = new Meter(this.limits.attemptUsd);
    let outcome: AttemptOutcome;
    try {
      outcome = await this.run(id, candidate, prompt, meter, signal);
    } catch (error) {
      outcome = { state: "error", reason: clip(error, 300), costUsd: meter.spent };
    }
    if (signal.aborted) {
      await db.query("delete from heal_attempts where id = $1", [id]);
      console.log(JSON.stringify({ type: "heal_stopped", bot: candidate.bot, ...subject, costUsd: Math.round(meter.spent * 1e6) / 1e6 }));
      return null;
    }
    await db.query(`
      update heal_attempts set state = $2, reason = $3, cost_usd = $4, summary = $5, files_changed = $6, lines_added = $7, lines_removed = $8,
        diff = $9, check_ok = $10, replay = $11, finished_at = now()
      where id = $1`,
      [id, outcome.state, outcome.reason, Math.round(outcome.costUsd * 1e6) / 1e6, outcome.summary ?? null, outcome.diff?.files.length ?? null, outcome.diff?.added ?? null, outcome.diff?.removed ?? null,
        outcome.diff?.text || null, outcome.checkOk ?? null, outcome.replay ? JSON.stringify(outcome.replay) : null]);
    const ended = { ...subject, state: outcome.state, reason: clip(outcome.reason, 200), costUsd: Math.round(outcome.costUsd * 1e6) / 1e6, ms: Date.now() - started, ...(outcome.diff ? { files: outcome.diff.files.length, lines: outcome.diff.added + outcome.diff.removed } : {}) };
    const kind = outcome.state === "verified" ? "heal_verified" : "heal_failed";
    console.log(JSON.stringify({ type: kind, bot: candidate.bot, ...ended }));
    await opsEvent(db, kind, candidate.bot, ended, this.options.node ?? null);
    return id;
  }

  /** The attempt's steps (the class's comment); throws only for our own failures (state `error`). */
  private async run(id: string, candidate: HealCandidate, prompt: string, meter: Meter, signal: AbortSignal): Promise<AttemptOutcome> {
    const { db } = this.options;
    const limits = this.limits;
    const { bot, kind } = candidate;
    const { rows: [live] } = await db.query("select script, manifest from bot_versions where bot = $1 and version = $2", [bot, candidate.version]);
    if (!live) throw new Error(`no version ${candidate.version}`);
    const sources = await this.options.sources(bot, candidate.version);
    if (!sources) throw new Error(`v${candidate.version}'s sources were not recorded`);
    const scratch = await this.options.scratch(bot, id, sources, candidate.version);
    /** Where the attempt keeps its copies of servers' databases (per-server storage), once it has one. */
    let copies: string | undefined;
    try {
      await db.query("update heal_attempts set volume = $2 where id = $1", [id, scratch.id]);
      const agent = await this.options.worker(bot, scratch);
      await db.query("update heal_attempts set agent = $2 where id = $1", [id, agent]);

      // 2. The worker's run, within the attempt's cap.
      const requestId = `heal-${id}`;
      await this.options.prompt(agent, { text: prompt, requestId, spendUsd: limits.attemptUsd });
      const deadline = Date.now() + limits.runSeconds * 1000;
      let record: RequestRecord | null = null;
      for (;;) {
        await sleep(limits.pollMs, signal);
        if (signal.aborted) { await this.options.abort(agent).catch(() => {}); throw new Error("stopped"); }
        record = await this.options.request(agent, requestId);
        if (record && record.state !== "running" && record.state !== "queued") break;
        if (Date.now() > deadline) {
          await this.options.abort(agent).catch(() => {});
          return { state: "error", reason: `the heal worker ran past ${limits.runSeconds} s`, costUsd: meter.spent };
        }
      }
      const result = record?.outcome?.result;
      const usage = result?.usage;
      meter.add(Number(usage?.costUsd ?? 0) + Number(usage?.subagentCostUsd ?? 0));
      const summary = clip(result?.reply ?? "", 500) || undefined;
      const failed = result?.error ?? record?.outcome?.error ?? record?.error ?? (record?.status === "failed" ? "failed" : null);
      if (failed) {
        const code = result?.code ?? "";
        const state = code === "spend_limit" || code === "end_user_credit" || meter.over ? "over_budget" : "error";
        return { state, reason: `the heal worker's run ended: ${clip(`${code ? `${code}: ` : ""}${failed}`, 250)}`, costUsd: meter.spent, ...(summary ? { summary } : {}) };
      }

      // 3. What it left in /bot: the diff, check, and the replay.
      const fixed = { ...await scratch.files() };
      const diff = diffFiles(codeOf(sources), codeOf(fixed));
      const notes: string[] = [];
      const base = { costUsd: meter.spent, ...(summary ? { summary } : {}), diff };
      const scope = healDiffReason(diff);
      if (scope) return { ...base, state: "fix_failed", reason: scope };
      const checked = await this.options.check(fixed);
      const check = problemText(checked.problems);
      if (!checked.ok) return { ...base, state: "fix_failed", reason: `check failed: ${check.join("; ")}`, checkOk: false, replay: { check, notes } };
      const bundled = await this.options.bundle(fixed);
      if (!bundled.ok) return { ...base, state: "fix_failed", reason: `the fix doesn't build: ${problemText(bundled.problems).join("; ")}`, checkOk: true, replay: { check, notes } };

      // A bot's data stays where its storage mode put it: a fix that switches mode would leave it behind.
      const perServer = live.manifest?.storage === "server";
      if (perServer !== (bundled.manifest.storage === "server")) return { ...base, state: "fix_failed", reason: "the fix changes manifest.storage, which would leave the bot's data behind", checkOk: true, replay: { check, notes } };
      if (perServer && !this.options.exportServerDatabase) return { ...base, state: "not_reproduced", reason: "check passed; replay not run: per-server storage, and no copies of its servers' databases here", checkOk: true, replay: { check, notes } };

      const { rows: failedRows } = await db.query(`
        select p.event_id::text as id, p.payload from bot_event_payloads p
        where p.event_id = any($1::bigint[]) and not p.ok and not p.payload ? 'truncated' order by p.event_id desc limit $2`,
        [candidate.eventIds, candidate.class === "ai_timeout" ? limits.aiTimeoutReplays : limits.failedReplays]);
      if (!failedRows.length) return { ...base, state: "not_reproduced", reason: "check passed; replay not run: no captured payload of the failed events", checkOk: true, replay: { check, notes } };
      const database = await this.options.exportDatabase(bot).catch(error => {
        // An empty fallback would manufacture a missing-table failure, then falsely verify its "fix".
        if (kind === "state:sql_schema") throw error;
        notes.push(`no copy of its data (${clip(error, 120)}): replayed against an empty database`);
        return null;
      });
      const { rows: successRows } = await db.query(`
        select p.event_id::text as id, p.payload from bot_event_payloads p
        where p.bot = $1 and p.ok and not p.payload ? 'truncated' order by p.at desc, p.event_id desc limit $2`,
        [bot, limits.successReplays]);
      if (!successRows.length) notes.push("no sampled successes available");
      const events = failedRows.map(row => ({ id: row.id as string, payload: row.payload as Json }));
      const successes = successRows.map(row => ({ id: row.id as string, payload: row.payload as Json }));
      // Per-server storage: a copy of each replayed event's server's database too, taken when a replay first reaches
      // that server and kept on disk, not in memory: both versions run against the same copy, read back for each use
      // (the replay holds one server's at a time). A server with none starts empty and gets the migrations, as its
      // first live event does.
      const taken = new Map<string, Promise<string | null>>();
      const server = async (guild: string): Promise<Uint8Array | null> => {
        let file = taken.get(guild);
        if (!file) {
          file = (async () => {
            const copy = await this.options.exportServerDatabase!(bot, guild).catch(error => {
              if (kind === "state:sql_schema") throw error;
              notes.push(`no copy of server ${guild}'s data (${clip(error, 120)}): replayed against an empty database`);
              return null;
            });
            if (!copy) return null;
            copies ??= await mkdtemp(join(tmpdir(), "camel-bots-heal-copies-"));
            const path = join(copies, `${guild}.sqlite`);
            await writeFile(path, copy);
            return path;
          })();
          taken.set(guild, file);
        }
        const path = await file;
        return path ? new Uint8Array(await readFile(path)) : null;
      };
      // Run the same payloads against the same snapshot on both versions. replayEvents rolls back each event,
      // including schema changes, so one replay cannot repair the baseline or poison a later sample.
      const replay = (script: string, manifest: BotManifest) => replayEvents({
        bot, script, manifest, events: [...events, ...successes], database, ...(perServer ? { server } : {}), signal, workers: this.workers,
        ...(this.options.pool ? { pool: this.options.pool } : {}),
        ...(this.options.ai ? {
          ai: (request, options) => this.options.ai!.run({ bot, heal: { left: () => meter.left }, spent: usd => meter.add(usd) }, request, options),
          decide: (request, options) => this.options.ai!.decide({ bot, heal: { left: () => meter.left }, spent: usd => meter.add(usd) }, request, options),
        } : {}),
        ...(this.options.fetch ? { fetch: (url, init) => this.options.fetch!(bot, url, init) } : {}),
        ...(this.options.secrets ? { secrets: this.options.secrets(bot) } : {}),
      });
      const old = kept(await replay(live.script, live.manifest)), fixedRuns = kept(await replay(bundled.script, bundled.manifest));
      const failedIds = new Set(events.map(event => event.id)), successIds = new Set(successes.map(event => event.id));
      const results = {
        failedOld: old.filter(run => failedIds.has(run.event)), failedNew: fixedRuns.filter(run => failedIds.has(run.event)),
        successOld: old.filter(run => successIds.has(run.event)), successNew: fixedRuns.filter(run => successIds.has(run.event)),
      };
      const recorded = { ...results, check, data: database ? "copy" as const : "empty" as const, notes };
      if (meter.over) return { ...base, costUsd: meter.spent, state: "over_budget", reason: `the attempt's $${limits.attemptUsd} was spent replaying`, checkOk: true, replay: recorded };
      const verdict = healVerdict(kind, results);
      return { ...base, costUsd: meter.spent, state: verdict.state, reason: verdict.reason, checkOk: true, replay: recorded };
    } finally {
      if (copies) await rm(copies, { recursive: true, force: true }).catch(() => {});
      await scratch.remove().catch(error => console.error(JSON.stringify({ type: "heal_scratch_remove_failed", bot, attempt: id, error: clip(error, 200) })));
    }
  }
}
