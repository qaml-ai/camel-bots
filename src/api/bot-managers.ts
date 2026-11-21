import { createHash, randomBytes } from "node:crypto";
import type { Agents, DefinitionInput } from "@camelai/run";
import { transaction, type Db, type Sql } from "../db.ts";
import { BUILDER_BUCKET, type EndUserCredits } from "../app/credits.ts";
import { DATA_POLICY, type RequestRecord } from "../app/camelrun.ts";
import { LEAD_BLOCK } from "../shared/lead-block.ts";
import { MANAGER_BLOCK, managerAnswerBlock } from "../shared/manager-answer.ts";
import { mountDraft } from "./drafts.ts";
import { guideDoc, withoutTemplates } from "./guides.ts";
import type { BotWorkers, OperatorCall } from "./bot-workers.ts";
import { WORKER_OUTPUT, WORKER_SECTIONS, guideSections } from "./worker-shapes.ts";
import { botAccess } from "./sharing.ts";

/**
 * Bots' manager agents: every bot has one top-level camelRun agent, `bot-manager-<bot>`,
 * made on its first brief, writing its draft alongside direct builder edits. Every person working on the bot keeps their own camel-builder
 * chat; for a change to the bot's code their camel-builder writes a brief (work_on_bot), which camel-bots checks (the
 * person may work on the bot, as the tables say now) and prompts the manager agent with, as that person (`from`), with
 * their own words beside it. camelRun runs the manager agent's prompts one turn each, in order (its default queue), so a
 * brief sent while it works waits behind the one under way, and each brief gets its own answer. When a brief's run
 * settles, camel-bots prompts the camel-builder of the person who sent it with the answer (a `<bot-manager>` block, its
 * own run `notice`), so it reaches them wherever they are (the web chat, a DM, the ChatGPT app). Nobody else sees it.
 *
 * Not a worker (src/api/bot-workers.ts): a worker is a sub-agent of one person's camel-builder, and since camelRun #740
 * a sub-agent is reachable only through its parent; a manager agent is reached by camel-bots on behalf of everyone who
 * works on the bot. It keeps its own history across briefs and people, the bot's NOTES.md, and a one-line objective.
 *
 * Who pays: whoever asked. Each brief's prompt names its person as the run's payer (camelRun's per-prompt `endUser`),
 * from their "builder" bucket, so its run, and what it starts, spends from their credit, not the bot owner's (the
 * agent's subject, which its tools' identity stays). Before a brief is sent their camel-builder day is read as their
 * own messages' is (Builder.admit): one with nothing left hears so, as for a message. A brief's cost is also kept with
 * the brief (manager_briefs.cost_usd). Its previews run as that person too, and their camel-builder turns, the brief's
 * and the answer's, are theirs as always.
 *
 * Batching: camelRun's `queue: {mode: "batch"}` never merges a prompt with an output schema, and every brief has one, so
 * it would only hold a brief to an idle agent for its window: the manager agents keep the default queue.
 */

const PRODUCTION_URL = "https://bots.camelai.com";
const envPart = (publicUrl: string) => createHash("sha256").update(new URL(publicUrl).host).digest("hex").slice(0, 8);

/** A bot's manager agent's key in camelRun: `bot-manager-<bot>` for production, `bot-manager-<8 hex of sha256(host)>-<bot>` elsewhere. */
export function managerKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-manager-${bot}` : `bot-manager-${envPart(publicUrl)}-${bot}`;
}

/** The manager agents' definition key, one per environment. */
export function managerDefinitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bot-manager";
  return `camel-bot-manager-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

/** The manager agents' audience for the builder tools' server. */
export function managerAudience(tenant: string, publicUrl: string): string {
  return `urn:camelrun:${tenant}:${managerDefinitionKey(publicUrl)}`;
}

/** What a manager agent is told: docs/bot-manager.md, then camel-builder's sections a worker has too, then docs/bot-authoring.md. */
export const MANAGER_INSTRUCTIONS = [
  guideDoc("bot-manager.md"),
  guideSections(guideDoc("bot-worker.md"), ["How you work"]),
  guideSections(guideDoc("builder.md"), WORKER_SECTIONS),
  guideDoc("bot-authoring.md"),
].join("\n");
export const managerInstructions = (templates = true) => templates ? MANAGER_INSTRUCTIONS : withoutTemplates(MANAGER_INSTRUCTIONS);

/** What a manager agent answers each brief with: a worker's answer, and its objective. */
export const MANAGER_OUTPUT = {
  ...WORKER_OUTPUT,
  properties: {
    ...WORKER_OUTPUT.properties,
    objective: { type: "string", description: "One line: what you are working toward on this bot now" },
  },
  required: [...WORKER_OUTPUT.required, "objective"],
};

/** A manager agent's runs' limits: its context, as camel-builder's, and a run's time. */
export const MANAGER_LIMITS = Object.freeze({ contextTokens: 250_000, maxSeconds: 900 });

/**
 * The person's own words in a message camel-builder got (a run's prompt): without the blocks camel-bots put before
 * them (src/api/builder.ts `lead`; ownWords keeps their words from passing as one). Null for a manager agent's answer,
 * or a message with no words of theirs.
 */
export function personWords(prompt: string | undefined): string | null {
  if (!prompt || prompt.startsWith(`<${MANAGER_BLOCK}>`)) return null;
  let rest = prompt;
  for (let found = LEAD_BLOCK.exec(rest); found; found = LEAD_BLOCK.exec(rest)) rest = rest.slice(found[0].length);
  rest = rest.trim();
  return rest ? rest.slice(0, 8_000) : null;
}

/** The brief as the manager agent gets it: which bot, who asked (their role), their words, then camel-builder's brief. */
export function managerBrief(input: { bot: string; person: { id: string; name: string }; owner: boolean; words: string | null; task: string }): string {
  return [
    `Your bot: ${input.bot} (pass bot: "${input.bot}").`,
    `From ${input.person.name} (Discord user ${input.person.id}, ${input.owner ? "the bot's owner" : "a collaborator on it"}), through their camel-builder.`,
    ...(input.words ? [`Their words:\n${input.words}`] : []),
    `camel-builder's brief:\n${input.task}`,
  ].join("\n\n");
}

/** camelRun's refusal of a prompt's payer it doesn't know (its 404 "Unknown end user", src/end-user-credits.ts requireExisting). */
export const unknownEndUser = (error: unknown) => {
  const { status, code, refusal } = error as { status?: number; code?: string; refusal?: string };
  return status === 404 && code === "NOT_FOUND" && refusal === "Unknown end user";
};

export type BriefStatus = "queued" | "running" | "done" | "failed" | "asked_back" | "stopped";

/** What a settled run of a manager agent answered: its output, or how it ended without one. */
export function answerOf(record: RequestRecord): { status: Exclude<BriefStatus, "queued" | "running">; answer: Record<string, unknown>; costUsd: number } {
  const result = record.outcome?.result;
  const usage = result?.usage;
  const costUsd = Number(usage?.costUsd ?? 0) + Number(usage?.subagentCostUsd ?? 0) + Number(usage?.imageCostUsd ?? 0);
  const stopped = result?.stopped ?? record.stopped;
  if (result?.code === "aborted" || result?.code === "cancelled" || stopped === "aborted") return { status: "stopped", answer: { status: "stopped" }, costUsd };
  const output = result?.output as Record<string, unknown> | undefined;
  if (output && typeof output === "object" && !Array.isArray(output) && !record.outcome?.error && !result?.error && record.status !== "failed") {
    if (typeof output.summary !== "string" || typeof output.saved !== "boolean" ||
        !["passed", "failed", "not_run"].includes(String(output.checks)) || !Array.isArray(output.questions) ||
        output.questions.some(question => typeof question !== "string")) {
      return { status: "failed", answer: { status: "failed", error: "The manager ended without a valid task result. Its draft is preserved; the task may be incomplete." }, costUsd };
    }
    // An informational task need not save or run checks. Only reject clearly empty stand-ins, not every saved:false.
    if (output.saved === false && output.checks === "not_run" && Array.isArray(output.questions) && !output.questions.length &&
        (typeof output.summary !== "string" || /^(?:placeholder|x|todo|tbd)?[.!\s]*$/i.test(output.summary.trim()))) {
      return { status: "failed", answer: { ...output, status: "failed", error: "The manager returned a placeholder without building or checking anything. The task is incomplete; ask it to finish the work." }, costUsd };
    }
    const asked = Array.isArray(output.questions) && output.questions.length > 0;
    return { status: asked ? "asked_back" : output.checks === "failed" ? "failed" : "done", answer: { ...output, status: output.checks === "failed" ? "failed" : "completed" }, costUsd };
  }
  const error = String(result?.error ?? record.outcome?.error ?? record.error ?? (stopped ? `stopped: ${stopped}` : "it ended without an answer")).slice(0, 500);
  return { status: "failed", answer: { status: "failed", error, ...(typeof result?.reply === "string" && result.reply ? { reply: result.reply.slice(0, 1_500) } : {}) }, costUsd };
}

export interface Brief { id: string; bot: string; agent: string; person: string; builderAgent: string; request: string; notice: string; state: string; status: BriefStatus; createdAt: Date }

export interface ManagerNotice {
  originalBuilder: string;
  owner: string;
  requestId: string;
  body: (sql: Sql) => Promise<{ text: string; from: { id: string; name: string }; metadata: { brief: string } }>;
}

export interface ManagersConfig {
  db: Db;
  agents: Agents;
  publicUrl: string;
  toolsUrl: string;
  tenantId: () => Promise<string>;
  call: OperatorCall;
  sendNotice: (notice: ManagerNotice) => Promise<void>;
  model?: string;
  thinking?: NonNullable<DefinitionInput["thinkingLevel"]>;
  templates?: boolean;
  /** What a person hears when their camel-builder day is used up (Builder.dayUsed): a brief refused for their credit says it. */
  dayUsed?: () => string;
  /** A bot's draft volume (made when it has none), for the manager agent's /bot. */
  draft: (bot: string) => Promise<{ id: string }>;
  /** An owner's worker may still be finishing when the first editor joins. */
  workers: Pick<BotWorkers, "holds">;
  /** Local Postgres end-user credits (when enabled, debited as manager briefs settle). */
  credits?: EndUserCredits;
  /** How long a follow waits on a brief in this process before the sweep takes over. */
  followMs?: number;
}

const CALL_MS = 10_000;
/** Runtime's 15 minute limit plus a minute to settle. Never free the writer until the request confirms completion. */
export const MANAGER_OVERDUE_MS = (MANAGER_LIMITS.maxSeconds + 60) * 1000;
export const MANAGER_STOP_REQUESTED = "Stopped by the person who sent this brief.";
export const MANAGER_TIMEOUT = "The manager exceeded its 15 minute run limit and was stopped. Its draft is preserved; the task may be incomplete.";
/** How long an answer is tried to be delivered before it is given up on (undelivered). */
const DELIVER_FOR = "24 hours";
/** A brief camelRun never shows: sent again every resendMs, `resends` times, then failed. */
export const NEVER_TAKEN = Object.freeze({ resendMs: 30_000, resends: 3, error: "camelRun never took this brief, though it was sent several times. Send it again." });

/** What a brief that never ran answers: why it stopped. */
const stoppedAnswer = (_why: "removed") => ({ status: "stopped", note: "They no longer work on this bot." });
/** Briefs the activity list shows at most. */
const ACTIVITY_LIMIT = 50;

const rowBrief = (row: any): Brief => ({ id: row.id, bot: row.bot, agent: row.agent, person: row.person, builderAgent: row.builder_agent, request: row.request, notice: row.notice, state: row.state, status: row.status, createdAt: row.created_at });

export class BotManagers {
  readonly config: ManagersConfig;
  private definition?: Promise<string>;
  private readonly following = new Set<string>();
  private sweepAfter: string | null = null;

  constructor(config: ManagersConfig) {
    this.config = config;
  }

  definitionId(): Promise<string> {
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<string> {
    const { publicUrl, toolsUrl, model, thinking } = this.config;
    const body = {
      name: "camel-bot-manager",
      description: "A camel-bots bot's manager agent: writes its code from the briefs its people's camel-builders send it",
      systemPrompt: managerInstructions(this.config.templates !== false),
      fileTools: true,
      ...DATA_POLICY,
      ...(model ? { model } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      runLimits: { ...MANAGER_LIMITS },
      mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" as const }, exposure: "direct" as const, audience: managerAudience(await this.config.tenantId(), publicUrl) }],
      applyOnUpdate: true,
    };
    return (await this.config.agents.runtime.upsertDefinition(managerDefinitionKey(publicUrl), body as DefinitionInput)).id;
  }

  /** The bot's manager agent, or null before its first brief. */
  async agentOf(bot: string): Promise<string | null> {
    const { rows: [row] } = await this.config.db.query("select agent from bot_managers where bot = $1", [bot]);
    return row?.agent ?? null;
  }

  /**
   * The bot's manager agent, made (or brought up to date) with its subject the bot's owner (who pays for its runs) and
   * its context `{ builder: "manager", bot }` (out of the model's reach; the tools go by it), and recorded. Its draft is
   * mounted only as it is given a brief (dispatch), under the bot's lock.
   */
  async ensure(owner: string, bot: string): Promise<string> {
    const { session } = await this.config.agents.runtime.upsertAgent(managerKey(this.config.publicUrl, bot), {
      definition: await this.definitionId(), subject: owner, context: { builder: "manager", bot }, name: "bot-manager", bucket: BUILDER_BUCKET,
    });
    await this.config.db.query("insert into bot_managers (bot, agent) values ($1, $2) on conflict (bot) do update set agent = excluded.agent", [bot, session.id]);
    return session.id;
  }

  /**
   * Send a brief to the bot's manager agent: recorded (manager_briefs, pending), then given to it by `dispatch` when
   * it has no other brief (at once, if it has none). The same call again (`callKey`) is the same brief. Its follow
   * starts here. The caller has checked the person may work on the bot; dispatch checks again as it gives it.
   */
  async send(input: {
    bot: { id: string; name: string }; owner: string; person: { id: string; name: string };
    builderAgent: string; builderRequest: string | null; task: string; words: string | null; callKey: string | null;
  }): Promise<{ brief: Brief; queuedBehind: number; again: boolean }> {
    const { db } = this.config;
    if (input.callKey) {
      const { rows: [known] } = await db.query("select * from manager_briefs where call_key = $1", [input.callKey]);
      if (known) return { brief: rowBrief(known), queuedBehind: 0, again: true };
    }
    const agent = await this.ensure(input.owner, input.bot.id);
    const id = `mb_${input.callKey ? createHash("sha256").update(input.callKey).digest("hex").slice(0, 32) : randomBytes(16).toString("hex")}`;
    const { rows: [ahead] } = await db.query("select count(*)::int as n from manager_briefs where bot = $1 and state in ('pending', 'sent')", [input.bot.id]);
    const prompt = managerBrief({ bot: input.bot.name, person: input.person, owner: input.person.id === input.owner, words: input.words, task: input.task });
    const { rows: [row] } = await db.query(`
      insert into manager_briefs (id, bot, agent, person, builder_agent, builder_request, call_key, request, notice, task, words, prompt)
      values ($1, $2, $3, $4, $5, $6, $7, $1, $1 || '_answer', $8, $9, $10)
      on conflict (id) do update set id = excluded.id returning *`,
      [id, input.bot.id, agent, input.person.id, input.builderAgent, input.builderRequest, input.callKey, input.task, input.words, prompt]);
    const brief = rowBrief(row);
    console.log(JSON.stringify({ type: "manager_brief_queued", brief: brief.id, bot: input.bot.id, agent, person: input.person.id, queuedBehind: ahead.n }));
    await this.dispatch(input.bot.id).catch(error => console.error(JSON.stringify({ type: "manager_dispatch_failed", bot: input.bot.id, error: (error as Error).message })));
    this.follow(brief.id);
    return { brief, queuedBehind: ahead.n, again: false };
  }

  /**
   * `work` holding the bot's lock (a transaction's advisory lock), only for reading and writing rows, never across a
   * network call: what gives the manager agent a brief and what stops it (unsharing, removing someone) never interleave
   * their records. `wait` false: null at once when another holds it (dispatch, which is tried again).
   */
  private locked<T>(bot: string, work: (sql: Sql) => Promise<T>, wait = true): Promise<T | null> {
    return transaction(this.config.db, async sql => {
      const key = "hashtext('bot-manager:' || coalesce(current_schema(), '')), hashtext($1)";
      if (wait) await sql.query(`select pg_advisory_xact_lock(${key})`, [bot]);
      else if (!(await sql.query<{ got: boolean }>(`select pg_try_advisory_xact_lock(${key}) as got`, [bot])).rows[0]!.got) return null;
      return work(sql);
    });
  }

  /** Whether `person` may still have `bot`'s manager agent work for them: they still work on it. */
  private async allowed(sql: Sql | Db, bot: string, person: string): Promise<"ok" | "removed"> {
    return await botAccess(sql, person, bot) ? "ok" : "removed";
  }

  /**
   * Give the bot's manager agent its next brief, when it has none under way. A short locked step (never waiting for
   * the lock: another dispatch has it, and the brief's follow tries again) claims the oldest pending one (`sent`: one a
   * bot at most, manager_briefs_one_sent), checked as it goes (its person still working on it:
   * else it ends as stopped, and the next is looked at). Then, holding no transaction, the draft is mounted at its /bot
   * and the prompt sent. Then they are checked again: access revoked meanwhile, the run is
   * stopped and the draft taken back. So camelRun never holds a queued brief camel-bots can't take back.
   */
  async dispatch(bot: string): Promise<void> {
    for (let turns = 0; turns < 50; turns++) {
      // Let the owner's worker finish before claiming anything. No camelRun call under the dispatch lock.
      // Pending briefs' follow and sweep try again, including for workers started from the web chat.
      if (await this.config.workers.holds(bot)) return;
      const claimed = await this.locked(bot, async sql => {
        if ((await sql.query("select 1 from manager_briefs where bot = $1 and state = 'sent'", [bot])).rowCount) return "busy" as const;
        const { rows: [next] } = await sql.query("select * from manager_briefs where bot = $1 and state = 'pending' order by created_at, id limit 1", [bot]);
        if (!next) return "idle" as const;
        const allowed = await this.allowed(sql, bot, next.person);
        if (allowed !== "ok") {
          await sql.query("update manager_briefs set state = 'ended', status = 'stopped', output = $2, ended_at = now() where id = $1 and state = 'pending'", [next.id, JSON.stringify(stoppedAnswer(allowed))]);
          return { kind: "ended" as const, id: next.id as string };
        }
        await sql.query("update manager_briefs set state = 'sent', sent_at = now() where id = $1 and state = 'pending'", [next.id]);
        return { kind: "claimed" as const, brief: next };
      }, false);
      if (claimed === null || claimed === "busy" || claimed === "idle") return;
      if (claimed.kind === "ended") { this.follow(claimed.id); continue; }
      await this.give(claimed.brief);
      return;
    }
  }

  /**
   * A claimed brief given to the manager agent (outside any transaction): its draft mounted, its prompt sent (again,
   * when `resend`: the same request id, which camelRun answers once), then checked again (see dispatch).
   */
  private async give(brief: any, resend = false): Promise<void> {
    const { db } = this.config;
    try {
      await mountDraft(this.config.agents.runtime, brief.agent, await this.config.draft(brief.bot));
      const body = {
        text: brief.prompt, requestId: brief.request, from: { id: brief.person, name: await this.nameOf(db, brief.person) }, bucket: BUILDER_BUCKET, output: { schema: MANAGER_OUTPUT }, metadata: { brief: brief.id },
      };
      // The person who asked pays for its run (camelRun's per-prompt payer, `endUser`), from their "builder" bucket. Only
      // camelRun's refusal of an end user it doesn't know (they never had a metered run: unlikely, their camel-builder
      // sent this) bills its owner, the agent's subject, as before, and says so; a refusal of their credit never does.
      try { await this.config.call("POST", `/v1/agents/${encodeURIComponent(brief.agent)}/prompt`, { ...body, endUser: brief.person }, CALL_MS, "send the brief to the bot's manager agent"); }
      catch (error) {
        if (!unknownEndUser(error)) throw error;
        console.error(JSON.stringify({ type: "manager_brief_payer_fallback", brief: brief.id, person: brief.person, error: (error as Error).message.slice(0, 300) }));
        await this.config.call("POST", `/v1/agents/${encodeURIComponent(brief.agent)}/prompt`, body, CALL_MS, "send the brief to the bot's manager agent");
      }
      console.log(JSON.stringify({ type: resend ? "manager_brief_resent" : "manager_brief_sent", brief: brief.id, bot: brief.bot, agent: brief.agent, person: brief.person }));
    } catch (error) {
      // A refusal (a 4xx) ends it; anything else may still be a brief camelRun took: the follow reads its run, and
      // sends it again if camelRun never shows it.
      const status = (error as { status?: number }).status;
      if (status && status >= 400 && status < 500) {
        // Their credit ran out since their camel-builder's check: the brief fails with the words they'd hear for a message.
        const message = (status === 402 && (error as { code?: string }).code === "END_USER_CREDIT" ? this.config.dayUsed?.() : undefined) ?? (error as Error).message.slice(0, 500);
        await db.query("update manager_briefs set status = 'failed', state = 'ended', error = $2, output = $3, ended_at = now() where id = $1 and state = 'sent'", [brief.id, message, JSON.stringify({ status: "failed", error: message })]);
        this.follow(brief.id);
        return;
      }
      console.error(JSON.stringify({ type: "manager_brief_send_failed", brief: brief.id, error: (error as Error).message.slice(0, 300) }));
    }
    // Access revoked while it was being given: stop that run.
    const allowed = await this.allowed(db, brief.bot, brief.person);
    const { rows: [current] } = await db.query("select error from manager_briefs where id = $1", [brief.id]);
    if (current?.error === MANAGER_STOP_REQUESTED) await this.undo(brief, "requested");
    else if (allowed !== "ok") await this.undo(brief, allowed);
  }

  /** A brief given after its sender lost access: stop its run, including file-tool writes. */
  private async undo(brief: { id: string; bot: string; agent: string; request: string }, why: "removed" | "requested") {
    try { await this.config.call("POST", `/v1/agents/${encodeURIComponent(brief.agent)}/abort`, { requestId: brief.request }, CALL_MS, "stop the manager agent's brief"); }
    catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    console.log(JSON.stringify({ type: "manager_brief_stopped", brief: brief.id, bot: brief.bot, why }));
  }

  private async nameOf(sql: Sql | Db, person: string): Promise<string> {
    const { rows: [row] } = await sql.query<{ name: string | null }>("select name from users where id = $1", [person]);
    return row?.name ?? person;
  }

  /** Follow a brief in this process until its answer is delivered (the sweep picks up one a node lost). */
  follow(id: string) {
    if (this.following.has(id)) return;
    this.following.add(id);
    const until = Date.now() + (this.config.followMs ?? 2 * MANAGER_LIMITS.maxSeconds * 1000);
    void (async () => {
      try {
        while (Date.now() < until) if (await this.step(id, 20)) return;
      } catch (error) {
        console.error(JSON.stringify({ type: "manager_brief_follow_failed", brief: id, error: (error as Error).message }));
      } finally {
        this.following.delete(id);
      }
    })();
  }

  /**
   * One look at a brief: its run read (waiting up to `waitSeconds` while it runs), its end recorded, its answer
   * delivered to the camel-builder of the person who sent it. True once it needs nothing more.
   */
  async step(id: string, waitSeconds = 0): Promise<boolean> {
    const { db } = this.config;
    const { rows: [row] } = await db.query("select * from manager_briefs where id = $1", [id]);
    if (!row || row.state === "delivered" || row.state === "undelivered") return true;
    if (row.state === "pending") {
      await this.dispatch(row.bot);
      if ((await db.query("select state from manager_briefs where id = $1", [id])).rows[0]?.state === "pending") {
        if (waitSeconds) await new Promise(resolve => setTimeout(resolve, 1_000));
        return false;
      }
      return this.step(id, waitSeconds);
    }
    if (row.state === "sent") {
      let record: RequestRecord | null = null;
      try {
        record = await this.config.call("GET", `/v1/agents/${encodeURIComponent(row.agent)}/requests/${encodeURIComponent(row.request)}${waitSeconds ? `?wait=${waitSeconds}` : ""}`, undefined, (waitSeconds + 10) * 1000, "read the manager agent's run") as RequestRecord;
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
      }
      if (!record) {
        // Not taken (a prompt lost on its way): sent again with the same request id NEVER_TAKEN.resendMs on, up to
        // NEVER_TAKEN.resends times; after that it ends as failed, so the bot's next brief goes.
        if (Date.now() - new Date(row.sent_at ?? row.created_at).getTime() <= NEVER_TAKEN.resendMs) {
          if (waitSeconds) await new Promise(resolve => setTimeout(resolve, 1_000));
          return false;
        }
        if (row.resends < NEVER_TAKEN.resends) {
          const { rowCount } = await db.query("update manager_briefs set resends = resends + 1, sent_at = now() where id = $1 and state = 'sent' and resends = $2", [id, row.resends]);
          if (rowCount) await this.give(row, true);
          return false;
        }
        await db.query("update manager_briefs set status = 'failed', state = 'ended', error = $2, output = $3, ended_at = now() where id = $1 and state = 'sent'",
          [id, NEVER_TAKEN.error, JSON.stringify({ status: "failed", error: NEVER_TAKEN.error })]);
      } else if (record.state !== "completed") {
        // A live-looking record used to hold this bot's queue forever, even after follow() gave up. Cancel only
        // this request, then keep the lock/brief until a later read confirms its end. A failed/uncertain abort
        // must never admit another writer. sent_at is the fallback for old records with no runtime timestamps.
        const began = record.began ?? record.startedAt ?? new Date(row.sent_at ?? row.created_at).getTime();
        if (row.error === MANAGER_STOP_REQUESTED || (Number.isFinite(began) && Date.now() - began > MANAGER_OVERDUE_MS)) {
          if (row.error !== MANAGER_STOP_REQUESTED) await db.query("update manager_briefs set error = $2 where id = $1 and state = 'sent'", [id, MANAGER_TIMEOUT]);
          await this.config.call("POST", `/v1/agents/${encodeURIComponent(row.agent)}/abort`, { requestId: row.request }, CALL_MS, row.error === MANAGER_STOP_REQUESTED ? "stop the requested manager brief" : "stop an overdue manager brief");
        }
        if (row.status === "queued" && (record.began !== undefined || record.startedAt !== undefined)) await db.query("update manager_briefs set status = 'running' where id = $1 and status = 'queued'", [id]);
        return false;
      } else {
        const settled = answerOf(record);
        const { costUsd } = settled;
        const timedOut = row.error === MANAGER_TIMEOUT && settled.status === "stopped";
        const status = timedOut ? "failed" : settled.status;
        const answer = timedOut ? { ...settled.answer, status: "failed", error: MANAGER_TIMEOUT } : row.error === MANAGER_STOP_REQUESTED && settled.status === "stopped" ? { ...settled.answer, note: MANAGER_STOP_REQUESTED } : settled.answer;
        await db.query(`update manager_briefs set state = 'ended', status = $2, output = $3, error = $4, cost_usd = $5, ended_at = now(),
            saved_hash = case when ($3::jsonb ->> 'saved')::boolean then (select saved_hash from app_bots where bot = manager_briefs.bot) end
          where id = $1 and state = 'sent'`, [id, status, JSON.stringify(answer), typeof answer.error === "string" ? answer.error : null, costUsd]);
        const objective = typeof answer.objective === "string" ? answer.objective.replace(/\s+/g, " ").trim().slice(0, 200) : "";
        if (objective) await db.query("update bot_managers set objective = $2, objective_at = now() where bot = $1", [row.bot, objective]);
        if (costUsd > 0 && this.config.credits?.isLocal) {
          await this.config.credits.debit(row.person, BUILDER_BUCKET, costUsd, `brief:${id}`, { call: "manager", bot: row.bot, agent: row.agent }).catch(error => {
            console.error(JSON.stringify({ type: "local_credit_manager_debit_failed", brief: id, bot: row.bot, person: row.person, error: (error as Error).message }));
          });
        }
        console.log(JSON.stringify({ type: "manager_brief_ended", brief: id, bot: row.bot, person: row.person, status, costUsd }));
      }
      // Its run over: the next brief goes.
      await this.dispatch(row.bot).catch(error => console.error(JSON.stringify({ type: "manager_dispatch_failed", bot: row.bot, error: (error as Error).message })));
    }
    return this.deliver(id);
  }

  /**
   * An ended brief's answer, sent to the camel-builder of the person who asked as its own run (`notice`, so sent once),
   * as that person's: camelRun charges it to them. One who no longer works on the bot hears only that it stopped.
   */
  private async deliver(id: string): Promise<boolean> {
    const { db } = this.config;
    const { rows: [row] } = await db.query(`select t.*, d.name, t.created_at < now() - interval '${DELIVER_FOR}' as stale
      from manager_briefs t left join discord_bots d using (bot) where t.id = $1`, [id]);
    if (!row || row.state !== "ended") return true;
    try {
      await this.config.sendNotice({
        originalBuilder: row.builder_agent, owner: row.person, requestId: row.notice,
        body: async sql => {
          const still = await botAccess(sql, row.person, row.bot);
          const answer = still ? row.output ?? { status: "failed", error: row.error ?? "it ended without an answer" }
            : { status: "stopped", note: "They no longer work on this bot, so its manager's answer isn't shown." };
          return {
            text: managerAnswerBlock(row.name ?? row.bot, row.agent, answer, row.id),
            from: { id: row.person, name: `@${row.name ?? row.bot}'s manager` }, metadata: { brief: id },
          };
        },
      });
    } catch (error) {
      const { status, code } = error as { status?: number; code?: string };
      if (code === "builder_moving" && !row.stale) return false;
      console.error(JSON.stringify({ type: "manager_brief_delivery_failed", brief: id, status: status ?? null, error: (error as Error).message.slice(0, 300) }));
      if (row.stale || (status && status >= 400 && status < 500 && status !== 409 && status !== 429)) {
        await db.query("update manager_briefs set state = 'undelivered' where id = $1 and state = 'ended'", [id]);
        return true;
      }
      return false;
    }
    await db.query("update manager_briefs set state = 'delivered', delivered_at = now() where id = $1 and state = 'ended'", [id]);
    return true;
  }

  /** Every open brief this process doesn't follow, looked at once (a node's timer): what a lost node left goes on. */
  async sweep(): Promise<void> {
    const { rows } = await this.config.db.query(`select id from manager_briefs where state in ('pending', 'sent', 'ended') and ($1::text is null or id > $1) order by id limit 200`, [this.sweepAfter]);
    this.sweepAfter = rows.length === 200 ? rows[rows.length - 1]!.id : null;
    for (const { id } of rows) {
      if (this.following.has(id)) continue;
      try { await this.step(id); }
      catch (error) { console.error(JSON.stringify({ type: "manager_brief_sweep_failed", brief: id, error: (error as Error).message })); }
    }
  }

  /** Whether the bot's manager agent works on a brief now (one under way or queued), as the briefs and camelRun say. */
  async busy(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query(`select m.agent, exists (select 1 from manager_briefs t where t.bot = m.bot and t.state in ('pending', 'sent')) as open
      from bot_managers m where m.bot = $1`, [bot]);
    if (!row) return false;
    if (row.open) return true;
    try {
      const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(row.agent)}`, undefined, 5_000, "read the manager agent") as { busy?: boolean; queuedRuns?: number };
      return found.busy === true || (found.queuedRuns ?? 0) > 0;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false;
      throw error;
    }
  }

  /** The brief a manager agent's run is for (its tools' calls carry their run's id), or null. */
  async briefOfRun(agent: string, request: string | undefined): Promise<{ id: string; person: string } | null> {
    if (!request) return null;
    const { rows: [row] } = await this.config.db.query("select id, person from manager_briefs where agent = $1 and request = $2 and state = 'sent'", [agent, request]);
    return row ? { id: row.id, person: row.person } : null;
  }

  /** A failed brief whose notification has also been given up on. Its run may never have been admitted. */
  async undeliveredFailure(person: string, builder: string, notice: string, agent: string, request: string): Promise<number | undefined> {
    const { rows: [row] } = await this.config.db.query<{ ended_at: Date }>(`select ended_at from manager_briefs
      where id = $1 and request = $1 and person = $2 and builder_agent = $3 and notice = $4 and agent = $5
        and state = 'undelivered' and status = 'failed' and ended_at is not null`, [request, person, builder, notice, agent]);
    return row?.ended_at.getTime();
  }

  /** A preview run a manager agent made in a brief's run: kept with that brief. */
  async recordPreview(brief: string, run: number) {
    await this.config.db.query("update manager_briefs set preview_runs = array_append(coalesce(preview_runs, '{}'), $2::int) where id = $1", [brief, run]);
  }

  /** The briefs camel-builder `builderAgent`'s runs `requests` sent, in order. */
  async sentBy(requests: readonly string[], builderAgent: string): Promise<Brief[]> {
    if (!requests.length) return [];
    const { rows } = await this.config.db.query("select * from manager_briefs where builder_request = any($1) and builder_agent = $2 order by created_at, id", [requests, builderAgent]);
    return rows.map(rowBrief);
  }

  /**
   * A shared bot's activity (GET /api/bots/:id/activity): its manager agent's objective, and who asked for what, newest
   * first: each brief's requester, status, place in the queue and, once it ended, the manager agent's one-line summary.
   * Never anyone's words, the brief, nor the manager agent's conversation.
   */
  async activity(bot: string, limit = ACTIVITY_LIMIT) {
    const { db } = this.config;
    const [{ rows: [manager] }, { rows }] = await Promise.all([
      db.query("select objective from bot_managers where bot = $1", [bot]),
      db.query(`select t.id, t.person, t.status, t.output ->> 'summary' as summary, t.saved_hash is not null as saved, t.released_version, t.created_at, t.ended_at,
          u.name as person_name, u.avatar_url
        from manager_briefs t left join users u on u.id = t.person where t.bot = $1 order by t.created_at desc, t.id desc limit $2`, [bot, Math.min(limit, ACTIVITY_LIMIT)]),
    ]);
    const open = rows.filter(row => row.status === "queued" || row.status === "running").reverse().map(row => row.id as string);
    return {
      objective: (manager?.objective as string | null) ?? null,
      briefs: rows.map(row => ({
        id: row.id as string, status: row.status as BriefStatus,
        queuePosition: open.includes(row.id) ? open.indexOf(row.id) + 1 : null,
        requester: { id: row.person as string, name: (row.person_name as string | null) ?? null, avatarUrl: (row.avatar_url as string | null) ?? null },
        summary: typeof row.summary === "string" ? row.summary.slice(0, 300) : null,
        saved: row.saved === true, releasedVersion: (row.released_version as number | null) ?? null,
        createdAt: row.created_at.toISOString(), endedAt: row.ended_at?.toISOString() ?? null,
      })),
    };
  }

  /** Lifecycle only, for the requester's chat when an AI answer cannot be delivered (for example, no credit). */
  async state(person: string, id: string) {
    const { rows: [row] } = await this.config.db.query("select id, bot, status, state, error, output from manager_briefs where id = $1 and person = $2", [id, person]);
    if (!row || !await botAccess(this.config.db, person, row.bot)) return null;
    const output = row.output as Record<string, unknown> | null;
    const answer = output ? {
      ...(typeof output.summary === "string" ? { summary: output.summary } : {}),
      ...(["passed", "failed", "not_run"].includes(String(output.checks)) ? { checks: output.checks } : {}),
      ...(typeof output.saved === "boolean" ? { saved: output.saved } : {}),
      ...(Array.isArray(output.questions) ? { questions: output.questions.filter(question => typeof question === "string") } : {}),
    } : null;
    return { id: row.id, status: row.status, state: row.state, error: row.error, answer };
  }

  /** Stop only the requester's own brief. Pending work never runs; a sent brief retains the writer until settled. */
  async stop(person: string, id: string): Promise<boolean> {
    const { db } = this.config;
    const { rows: [found] } = await db.query("select bot from manager_briefs where id = $1 and person = $2", [id, person]);
    if (!found) return false;
    const stopped = await this.locked(found.bot, async sql => {
      const { rows: [row] } = await sql.query("select * from manager_briefs where id = $1 and person = $2", [id, person]);
      if (!row || await this.allowed(sql, row.bot, person) !== "ok") return null;
      if (row.state === "pending") {
        await sql.query("update manager_briefs set state = 'ended', status = 'stopped', error = null, output = $2, ended_at = now() where id = $1 and state = 'pending'",
          [id, JSON.stringify({ status: "stopped", note: MANAGER_STOP_REQUESTED })]);
      } else if (row.state === "sent") {
        // Durable intent: a prompt still on its way is stopped by give() after it lands; a lost response is
        // reconciled by step(). An abort acknowledgement never releases the draft by itself.
        await sql.query("update manager_briefs set error = $2 where id = $1 and state = 'sent'", [id, MANAGER_STOP_REQUESTED]);
      }
      return row;
    });
    if (!stopped) return false;
    if (stopped.state === "sent") await this.undo(stopped, "requested");
    this.follow(id);
    if (stopped.state === "pending") await this.dispatch(stopped.bot);
    return true;
  }

  /**
   * Someone no longer works on the bot (removed, or they left): their briefs waiting here end as stopped, and the one
   * the manager agent runs now, if theirs, is stopped (camelRun's file tools would otherwise go on editing the draft for
   * them). The next brief goes once that run has ended.
   */
  async removed(bot: string, person: string): Promise<void> {
    const found = await this.locked(bot, async sql => {
      const { rows } = await sql.query<{ id: string }>(`update manager_briefs set state = 'ended', status = 'stopped', output = $3, ended_at = now()
        where bot = $1 and person = $2 and state = 'pending' returning id`, [bot, person, JSON.stringify(stoppedAnswer("removed"))]);
      const { rows: [running] } = await sql.query("select id, bot, agent, request from manager_briefs where bot = $1 and person = $2 and state = 'sent'", [bot, person]);
      return { ended: rows.map(row => row.id), running };
    });
    if (found?.running) await this.undo(found.running, "removed");
    for (const id of found?.ended ?? []) this.follow(id);
  }

  /** A bot is being deleted: its manager agent goes, in camelRun (its rows go with the bot). */
  async remove(bot: string) {
    const agent = await this.agentOf(bot);
    if (!agent) return;
    try { await this.config.call("DELETE", `/v1/agents/${encodeURIComponent(agent)}`, undefined, CALL_MS, "delete the manager agent"); }
    catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    await this.config.db.query("delete from bot_managers where bot = $1", [bot]);
  }
}
