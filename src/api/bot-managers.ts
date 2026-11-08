import { createHash, randomBytes } from "node:crypto";
import type { Agents, DefinitionInput } from "@camelai/run";
import { transaction, type Db, type Sql } from "../db.ts";
import { BUILDER_BUCKET } from "../app/credits.ts";
import { DATA_POLICY, type RequestRecord } from "../app/camelrun.ts";
import { LEAD_BLOCK } from "../shared/lead-block.ts";
import { MANAGER_BLOCK, managerAnswerBlock } from "../shared/manager-answer.ts";
import { mountDraft, unmountDraft } from "./drafts.ts";
import { guideDoc, withoutTemplates } from "./guides.ts";
import type { OperatorCall } from "./bot-workers.ts";
import { WORKER_OUTPUT, WORKER_SECTIONS, guideSections } from "./worker-shapes.ts";
import { botAccess } from "./sharing.ts";

/**
 * Shared bots' manager agents (src/api/sharing.ts): a shared bot has one top-level camelRun agent, `bot-manager-<bot>`,
 * made on its first brief, the only writer of its draft. Every person working on the bot keeps their own camel-builder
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
 * Who pays: camelRun charges an agent's runs to its subject (its end user), and a prompt can choose only the bucket.
 * Its subject is the bot's owner, so its runs spend from the owner's "builder" bucket (each prompt names it); a brief's
 * cost is kept with the brief (manager_briefs.cost_usd) and who asked for it. Its previews run as the person who asked,
 * so their AI is that person's. A requester's camel-builder turns, the brief's and the answer's, are theirs as always.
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

export type BriefStatus = "queued" | "running" | "done" | "failed" | "asked_back" | "stopped";

/** What a settled run of a manager agent answered: its output, or how it ended without one. */
export function answerOf(record: RequestRecord): { status: Exclude<BriefStatus, "queued" | "running">; answer: Record<string, unknown>; costUsd: number } {
  const result = record.outcome?.result;
  const usage = result?.usage;
  const costUsd = Number(usage?.costUsd ?? 0) + Number(usage?.subagentCostUsd ?? 0) + Number(usage?.imageCostUsd ?? 0);
  const stopped = result?.stopped ?? record.stopped;
  if (result?.code === "aborted" || result?.code === "cancelled" || stopped === "aborted") return { status: "stopped", answer: { status: "stopped" }, costUsd };
  const output = result?.output as Record<string, unknown> | undefined;
  if (output && typeof output === "object" && !record.outcome?.error) {
    const asked = Array.isArray(output.questions) && output.questions.length > 0;
    return { status: asked ? "asked_back" : output.checks === "failed" ? "failed" : "done", answer: { status: "completed", ...output }, costUsd };
  }
  const error = String(result?.error ?? record.outcome?.error ?? record.error ?? (stopped ? `stopped: ${stopped}` : "it ended without an answer")).slice(0, 500);
  return { status: "failed", answer: { status: "failed", error, ...(typeof result?.reply === "string" && result.reply ? { reply: result.reply.slice(0, 1_500) } : {}) }, costUsd };
}

export interface Brief { id: string; bot: string; agent: string; person: string; builderAgent: string; request: string; notice: string; state: string; status: BriefStatus; createdAt: Date }

export interface ManagersConfig {
  db: Db;
  agents: Agents;
  publicUrl: string;
  toolsUrl: string;
  tenantId: () => Promise<string>;
  call: OperatorCall;
  model?: string;
  thinking?: NonNullable<DefinitionInput["thinkingLevel"]>;
  templates?: boolean;
  /** A bot's draft volume (made when it has none), for the manager agent's /bot. */
  draft: (bot: string) => Promise<{ id: string }>;
  /** How long a follow waits on a brief in this process before the sweep takes over. */
  followMs?: number;
}

const CALL_MS = 10_000;
/** How long an answer is tried to be delivered before it is given up on (undelivered). */
const DELIVER_FOR = "24 hours";
/** A brief whose run never showed is given up on after this long. */
const NEVER_TAKEN_MS = 3_600_000;
/** Briefs the activity list shows at most. */
const ACTIVITY_LIMIT = 50;

const rowBrief = (row: any): Brief => ({ id: row.id, bot: row.bot, agent: row.agent, person: row.person, builderAgent: row.builder_agent, request: row.request, notice: row.notice, state: row.state, status: row.status, createdAt: row.created_at });

export class BotManagers {
  readonly config: ManagersConfig;
  private definition?: Promise<string>;
  private readonly following = new Set<string>();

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
      description: "A shared camel-bots bot's manager agent: writes its code from the briefs its people's camel-builders send it",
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
   * `work` holding the bot's lock (a transaction's advisory lock): what gives the manager agent a brief, and what stops
   * it (unsharing, removing someone), never interleave, so it never holds the draft or runs a brief it shouldn't.
   */
  private locked<T>(bot: string, work: (sql: Sql) => Promise<T>): Promise<T> {
    return transaction(this.config.db, async sql => {
      await sql.query("select pg_advisory_xact_lock(hashtext('bot-manager:' || coalesce(current_schema(), '')), hashtext($1))", [bot]);
      return work(sql);
    });
  }

  /**
   * Give the bot's manager agent its next brief, when it has none under way: under the bot's lock, the oldest pending
   * one, checked as it goes (the bot still shared, its person still working on it: else it ends as stopped, and the
   * next is looked at), with the draft mounted at its /bot. One brief a bot at a time (manager_briefs_one_sent): so
   * camelRun never holds a queued brief camel-bots can't take back, and each starts only once checked.
   */
  async dispatch(bot: string): Promise<void> {
    for (let turns = 0; turns < 50; turns++) {
      const draft = await this.config.draft(bot).catch(() => null);
      const outcome = await this.locked(bot, async sql => {
        if ((await sql.query("select 1 from manager_briefs where bot = $1 and state = 'sent'", [bot])).rowCount) return "busy" as const;
        const { rows: [next] } = await sql.query("select * from manager_briefs where bot = $1 and state = 'pending' order by created_at, id limit 1", [bot]);
        if (!next) return "idle" as const;
        const { rows: [shared] } = await sql.query("select 1 from bot_shares where bot = $1", [bot]);
        const access = shared ? await botAccess(sql, next.person, bot) : null;
        const stop = async (note: string) => {
          await sql.query("update manager_briefs set state = 'ended', status = 'stopped', output = $2, ended_at = now() where id = $1 and state = 'pending'", [next.id, JSON.stringify({ status: "stopped", note })]);
          return { ended: next.id as string };
        };
        if (!shared) return stop("The bot was unshared before its manager agent got to this.");
        if (!access) return stop("They no longer work on this bot.");
        if (!draft) return "busy" as const;
        await mountDraft(this.config.agents.runtime, next.agent, draft);
        try {
          await this.config.call("POST", `/v1/agents/${encodeURIComponent(next.agent)}/prompt`, {
            text: next.prompt, requestId: next.request, from: { id: next.person, name: await this.nameOf(sql, next.person) }, bucket: BUILDER_BUCKET, output: { schema: MANAGER_OUTPUT }, metadata: { brief: next.id },
          }, CALL_MS, "send the brief to the bot's manager agent");
        } catch (error) {
          // A refusal (a 4xx) ends it; a lost answer may still be a brief camelRun took: the follow reads its run.
          const status = (error as { status?: number }).status;
          if (status && status >= 400 && status < 500) {
            await sql.query("update manager_briefs set status = 'failed', state = 'ended', error = $2, output = $3, ended_at = now() where id = $1", [next.id, (error as Error).message.slice(0, 500), JSON.stringify({ status: "failed", error: (error as Error).message.slice(0, 500) })]);
            return { ended: next.id as string };
          }
        }
        await sql.query("update manager_briefs set state = 'sent' where id = $1 and state = 'pending'", [next.id]);
        console.log(JSON.stringify({ type: "manager_brief_sent", brief: next.id, bot, agent: next.agent, person: next.person }));
        return "sent" as const;
      });
      if (typeof outcome === "object") { this.follow(outcome.ended); continue; }
      return;
    }
  }

  private async nameOf(sql: Sql, person: string): Promise<string> {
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
        // Never taken (a prompt lost on its way): an hour on, it is given up on.
        if (Date.now() - new Date(row.created_at).getTime() <= NEVER_TAKEN_MS) {
          if (waitSeconds) await new Promise(resolve => setTimeout(resolve, 1_000));
          return false;
        }
        await db.query("update manager_briefs set status = 'failed', state = 'ended', error = 'The brief never reached the manager agent', ended_at = now() where id = $1 and state = 'sent'", [id]);
      } else if (record.state !== "completed") {
        if (row.status === "queued" && (record.began !== undefined || record.startedAt !== undefined)) await db.query("update manager_briefs set status = 'running' where id = $1 and status = 'queued'", [id]);
        return false;
      } else {
        const { status, answer, costUsd } = answerOf(record);
        await db.query(`update manager_briefs set state = 'ended', status = $2, output = $3, error = $4, cost_usd = $5, ended_at = now(),
            saved_hash = case when ($3::jsonb ->> 'saved')::boolean then (select saved_hash from app_bots where bot = manager_briefs.bot) end
          where id = $1 and state = 'sent'`, [id, status, JSON.stringify(answer), typeof answer.error === "string" ? answer.error : null, costUsd]);
        const objective = typeof answer.objective === "string" ? answer.objective.replace(/\s+/g, " ").trim().slice(0, 200) : "";
        if (objective) await db.query("update bot_managers set objective = $2, objective_at = now() where bot = $1", [row.bot, objective]);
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
    const { rows: [row] } = await db.query(`select t.*, d.name, a.agent as current_agent, t.created_at < now() - interval '${DELIVER_FOR}' as stale
      from manager_briefs t left join discord_bots d using (bot) left join builder_agents a on a.owner = t.person where t.id = $1`, [id]);
    if (!row || row.state !== "ended") return true;
    const still = await botAccess(db, row.person, row.bot);
    const answer = still ? row.output ?? { status: "failed", error: row.error ?? "it ended without an answer" }
      : { status: "stopped", note: "They no longer work on this bot, so its manager's answer isn't shown." };
    const builder = (row.current_agent as string | null) ?? row.builder_agent;
    try {
      await this.config.call("POST", `/v1/agents/${encodeURIComponent(builder)}/prompt`, {
        text: managerAnswerBlock(row.name ?? row.bot, row.agent, answer), requestId: row.notice,
        from: { id: row.person, name: `@${row.name ?? row.bot}'s manager` }, metadata: { brief: id },
      }, CALL_MS, "give camel-builder the manager agent's answer");
    } catch (error) {
      const status = (error as { status?: number }).status;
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
    const { rows } = await this.config.db.query("select id from manager_briefs where state in ('pending', 'sent', 'ended') order by created_at limit 200");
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
    const { rows: [row] } = await this.config.db.query("select id, person from manager_briefs where agent = $1 and request = $2", [agent, request]);
    return row ? { id: row.id, person: row.person } : null;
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

  /**
   * The bot was unshared: its manager agent's runs stop (the one under way, and those queued: each is answered as
   * stopped), and its draft leaves the manager agent's /bot, so only its owner's camel-builder writes it. The agent and
   * its conversation stay, for when it is shared again.
   */
  async stop(bot: string): Promise<void> {
    const agent = await this.agentOf(bot);
    const ended = await this.locked(bot, async sql => {
      const { rows } = await sql.query<{ id: string }>(`update manager_briefs set state = 'ended', status = 'stopped', output = $2, ended_at = now()
        where bot = $1 and state = 'pending' returning id`, [bot, JSON.stringify({ status: "stopped", note: "The bot was unshared before its manager agent got to this." })]);
      if (agent) {
        try { await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/abort`, {}, CALL_MS, "stop the manager agent"); }
        catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
        const { rows: [draft] } = await sql.query("select draft_volume from app_bots where bot = $1", [bot]);
        if (draft?.draft_volume) {
          try { await unmountDraft(this.config.agents.runtime, agent, draft.draft_volume); }
          catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
        }
      }
      return rows.map(row => row.id);
    });
    for (const id of ended) this.follow(id);
  }

  /**
   * Someone no longer works on the bot (removed, or they left): under the bot's lock, their briefs waiting here end as
   * stopped, and the one the manager agent runs now, if theirs, is stopped (camelRun's file tools would otherwise go on
   * editing the draft for them). The next brief goes once that run has ended.
   */
  async removed(bot: string, person: string): Promise<void> {
    const agent = await this.agentOf(bot);
    const ended = await this.locked(bot, async sql => {
      const { rows } = await sql.query<{ id: string }>(`update manager_briefs set state = 'ended', status = 'stopped', output = $3, ended_at = now()
        where bot = $1 and person = $2 and state = 'pending' returning id`, [bot, person, JSON.stringify({ status: "stopped", note: "They no longer work on this bot." })]);
      const { rows: [running] } = await sql.query("select id from manager_briefs where bot = $1 and person = $2 and state = 'sent'", [bot, person]);
      if (running && agent) {
        try { await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/abort`, { queued: "keep" }, CALL_MS, "stop the manager agent's brief"); }
        catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
        console.log(JSON.stringify({ type: "manager_brief_stopped", brief: running.id, bot, person, why: "removed" }));
      }
      return rows.map(row => row.id);
    });
    for (const id of ended) this.follow(id);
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
