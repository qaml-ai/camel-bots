import { createHash, randomBytes } from "node:crypto";
import type { Agents, DefinitionInput, VolumeHandle } from "@camelai/run";
import type { Db } from "../db.ts";
import { BUILDER_BUCKET } from "../app/credits.ts";
import { DATA_POLICY, type RequestRecord } from "../app/camelrun.ts";
import { mountDraft } from "./drafts.ts";
import { guideDoc, withoutTemplates } from "./guides.ts";
import { WORKER_OUTPUT, WORKER_SECTIONS, guideSections, type OperatorCall } from "./bot-workers.ts";

/**
 * Owner agents (OWNER_AGENTS): every bot gets one persistent top-level camelRun agent, `bot-owner-<bot>`, the only
 * writer of its draft, made on the bot's first handed-off change. A person's camel-builder becomes the front desk: it
 * talks with them and sends each change to the bot as a brief (work_on_bot), which camel-bots checks (the person may
 * edit the bot) and prompts the owner agent with, as the person (`from`), queued behind its current turn (camelRun's
 * default queue: one turn per brief, so each brief gets its own answer). When that run settles, camel-bots prompts the
 * camel-builder that asked with the answer (an `<owner-agent>` block, its own run `notice`), so the answer reaches the
 * person wherever they are (the web chat, a DM, the ChatGPT app).
 *
 * Unlike a worker (src/api/bot-workers.ts), which is a sub-agent of one person's camel-builder and since camelRun #740
 * reachable only through it, an owner agent is top-level: anyone camel-bots lets edit the bot (teams, later) and the
 * platform (self-healing, later) reach the same agent, its history and the bot's NOTES.md. Its subject is the bot's
 * owner, and it spends from their camel-builder bucket (the bot billing rules: the owner pays for their bot's builds).
 *
 * The switch (`OWNER_AGENTS`): `off` (the default: today's behaviour, camel-builder's prompt as it was), `percent:N`
 * (bots whose id hashes below N of 100: rolloutBucket, a stable sha256, not a list) or `on`. Per bot: a person's
 * camel-builder is the front desk when one of their bots uses an owner agent (in percent:N their other bots' changes go
 * to the bots' workers, which write them). Sticky: a bot that has an owner agent keeps it while the switch isn't off,
 * whatever the percentage; `off` is the kill switch (the agents and their conversations stay, and come back with the
 * switch); an operator retires one bot's (`scripts/ops.ts owner-agents retire <bot>`), which sends it back to
 * camel-builder's own path and keeps the agent's conversation.
 */

export type OwnerAgentsMode = { kind: "off" } | { kind: "percent"; percent: number } | { kind: "on" };

/** OWNER_AGENTS as a mode: `off` when unset or empty, `on`, or `percent:N` with N a whole number 0 to 100; else an error. */
export function ownerAgentsMode(value: string | undefined): OwnerAgentsMode {
  if (!value || value === "off") return { kind: "off" };
  if (value === "on") return { kind: "on" };
  const percent = /^percent:(\d{1,3})$/.exec(value);
  if (percent && Number(percent[1]) <= 100) return { kind: "percent", percent: Number(percent[1]) };
  throw new Error(`OWNER_AGENTS is off, on or percent:N (0 to 100): not "${value}"`);
}

/** A bot's place in the rollout, 0 to 99: the first 4 bytes of sha256("owner-agents:<bot>"), mod 100. Never changes. */
export function rolloutBucket(bot: string): number {
  return createHash("sha256").update(`owner-agents:${bot}`).digest().readUInt32BE(0) % 100;
}

/** Whether `mode` puts a bot that has no owner agent yet on owner agents. */
export function inRollout(mode: OwnerAgentsMode, bot: string): boolean {
  return mode.kind === "on" || (mode.kind === "percent" && rolloutBucket(bot) < mode.percent);
}

const PRODUCTION_URL = "https://bots.camelai.com";
const envPart = (publicUrl: string) => createHash("sha256").update(new URL(publicUrl).host).digest("hex").slice(0, 8);

/** A bot's owner agent's key in camelRun: `bot-owner-<bot>` for production, `bot-owner-<8 hex of sha256(host)>-<bot>` elsewhere. */
export function ownerAgentKey(publicUrl: string, bot: string): string {
  return new URL(publicUrl).origin === PRODUCTION_URL ? `bot-owner-${bot}` : `bot-owner-${envPart(publicUrl)}-${bot}`;
}

/** The owner agents' definition key, one per environment. */
export function ownerDefinitionKey(publicUrl: string): string {
  const url = new URL(publicUrl);
  if (url.origin === PRODUCTION_URL) return "camel-bot-owner";
  return `camel-bot-owner-${url.host.replace(/[^A-Za-z0-9_-]/g, "-")}`.slice(0, 80);
}

/** The owner agents' audience for the builder tools' server. */
export function ownerAudience(tenant: string, publicUrl: string): string {
  return `urn:camelrun:${tenant}:${ownerDefinitionKey(publicUrl)}`;
}

/** What an owner agent is told: docs/bot-owner.md, then camel-builder's sections a worker has too, then docs/bot-authoring.md. */
export const OWNER_INSTRUCTIONS = [
  guideDoc("bot-owner.md"),
  guideSections(guideDoc("builder.md"), WORKER_SECTIONS),
  guideDoc("bot-authoring.md"),
].join("\n");
export const ownerInstructions = (templates = true) => templates ? OWNER_INSTRUCTIONS : withoutTemplates(OWNER_INSTRUCTIONS);

/** What an owner agent answers each brief with: a worker's answer, and its objective. */
export const OWNER_OUTPUT = {
  ...WORKER_OUTPUT,
  properties: {
    ...WORKER_OUTPUT.properties,
    objective: { type: "string", description: "One line: what you are working toward on this bot now" },
  },
  required: [...WORKER_OUTPUT.required, "objective"],
};

/**
 * An owner agent's runs' limits: its context (as camel-builder's, so a long-lived bot's history doesn't make every
 * step read a million tokens) and a run's time, past which it stops and its answer says so.
 */
export const OWNER_LIMITS = Object.freeze({ contextTokens: 250_000, maxSeconds: 900 });

/** The block camel-builder gets an owner agent's answer in: a tag the person's own words can't make (ownWords). */
export const OWNER_BLOCK = "owner-agent";

/** An answer as camel-builder reads it: its tag, a line saying what it is, and the answer as JSON (`<` escaped). */
export function ownerAnswerBlock(bot: string, answer: Record<string, unknown>): string {
  const json = JSON.stringify({ bot, ...answer }).replace(/</g, "\\u003c");
  return [`<${OWNER_BLOCK}>`, `@${bot}'s owner agent answered the brief you sent it. This is not the person.`, json, `</${OWNER_BLOCK}>`].join("\n");
}

/** An `<owner-agent>` block's answer (ownerAnswerBlock), or null for any other text. */
export function readOwnerAnswer(text: string): Record<string, unknown> | null {
  const found = new RegExp(`^<${OWNER_BLOCK}>\\n[^\\n]*\\n([^\\n]*)\\n</${OWNER_BLOCK}>`).exec(text);
  if (!found) return null;
  try { return JSON.parse(found[1]!) as Record<string, unknown>; } catch { return null; }
}

/** The brief as the owner agent gets it: which bot, who asked (and that they may edit it), their words, the brief. */
export function ownerBrief(input: { bot: string; person: { id: string; name: string }; owner: boolean; words: string | null; task: string }): string {
  return [
    `Your bot: ${input.bot} (pass bot: "${input.bot}").`,
    `From ${input.person.name} (Discord user ${input.person.id}, ${input.owner ? "the bot's owner" : "allowed to edit it"}), through their camel-builder.`,
    ...(input.words ? [`Their words:\n${input.words}`] : []),
    `camel-builder's brief:\n${input.task}`,
  ].join("\n\n");
}

/** What a settled run of an owner agent answered: its output, or how it ended without one. */
export function answerOf(record: RequestRecord): { status: "done" | "failed" | "asked_back" | "stopped"; answer: Record<string, unknown>; costUsd: number } {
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

export interface OwnerTask { id: string; bot: string; agent: string; person: string; builderAgent: string; request: string; notice: string; state: string; status: string; createdAt: Date }

export interface OwnerAgentsConfig {
  db: Db;
  agents: Agents;
  publicUrl: string;
  toolsUrl: string;
  tenantId: () => Promise<string>;
  call: OperatorCall;
  mode: OwnerAgentsMode;
  model?: string;
  thinking?: NonNullable<DefinitionInput["thinkingLevel"]>;
  templates?: boolean;
  /** How long a follow waits on a run before the sweep takes over (in-process). */
  followMs?: number;
}

const CALL_MS = 10_000;
/** How long an answer is tried to be delivered before it is given up on (undelivered). */
const DELIVER_FOR = "24 hours";

const rowTask = (row: any): OwnerTask => ({ id: row.id, bot: row.bot, agent: row.agent, person: row.person, builderAgent: row.builder_agent, request: row.request, notice: row.notice, state: row.state, status: row.status, createdAt: row.created_at });

export class OwnerAgents {
  readonly config: OwnerAgentsConfig;
  private definition?: Promise<string>;
  private readonly following = new Set<string>();

  constructor(config: OwnerAgentsConfig) {
    this.config = config;
  }

  get mode(): OwnerAgentsMode { return this.config.mode; }

  /** The owner agent `bot` has (not retired), or null. Read whatever the mode. */
  async agentOf(bot: string): Promise<string | null> {
    const { rows: [row] } = await this.config.db.query("select agent from bot_owner_agents where bot = $1 and retired_at is null", [bot]);
    return row?.agent ?? null;
  }

  /**
   * Whether changes to `bot` go to its owner agent: never while the switch is off; always for a bot that has one
   * (sticky); never for a retired one; else as the rollout says.
   */
  async uses(bot: string): Promise<boolean> {
    if (this.mode.kind === "off") return false;
    const { rows: [row] } = await this.config.db.query("select retired_at from bot_owner_agents where bot = $1", [bot]);
    if (row) return row.retired_at === null;
    return inRollout(this.mode, bot);
  }

  /** Which of `bots` use owner agents (uses), in one query. */
  async using(bots: readonly string[]): Promise<Set<string>> {
    if (this.mode.kind === "off" || !bots.length) return new Set();
    const { rows } = await this.config.db.query("select bot, retired_at from bot_owner_agents where bot = any($1)", [bots]);
    const known = new Map(rows.map(row => [row.bot as string, row.retired_at === null]));
    return new Set(bots.filter(bot => known.get(bot) ?? inRollout(this.mode, bot)));
  }

  definitionId(): Promise<string> {
    return this.definition ??= this.upsertDefinition().catch(error => { this.definition = undefined; throw error; });
  }

  private async upsertDefinition(): Promise<string> {
    const { publicUrl, toolsUrl, model, thinking } = this.config;
    const body = {
      name: "camel-bot-owner",
      description: "A camel-bots bot's owner agent: writes its code from the briefs people's camel-builders send it",
      systemPrompt: ownerInstructions(this.config.templates !== false),
      fileTools: true,
      ...DATA_POLICY,
      ...(model ? { model } : {}),
      ...(thinking ? { thinkingLevel: thinking } : {}),
      runLimits: { ...OWNER_LIMITS },
      mcpServers: [{ name: "bot", url: toolsUrl, auth: { type: "runtime" as const }, exposure: "direct" as const, audience: ownerAudience(await this.config.tenantId(), publicUrl) }],
      applyOnUpdate: true,
    };
    return (await this.config.agents.runtime.upsertDefinition(ownerDefinitionKey(publicUrl), body as DefinitionInput)).id;
  }

  /**
   * The bot's owner agent, made (or brought up to date) with its draft at /bot, subject the bot's owner, context
   * `{ builder: "owner", bot }` (out of the model's reach; the tools go by it), and recorded.
   */
  async ensure(owner: string, bot: string, draft: VolumeHandle | { id: string }): Promise<string> {
    const { session } = await this.config.agents.runtime.upsertAgent(ownerAgentKey(this.config.publicUrl, bot), {
      definition: await this.definitionId(), subject: owner, context: { builder: "owner", bot }, name: "bot-owner", bucket: BUILDER_BUCKET,
    });
    await mountDraft(this.config.agents.runtime, session.id, { id: draft.id });
    await this.config.db.query(`insert into bot_owner_agents (bot, agent) values ($1, $2)
      on conflict (bot) do update set agent = excluded.agent where bot_owner_agents.retired_at is null`, [bot, session.id]);
    return session.id;
  }

  /**
   * Hand a brief to the bot's owner agent: recorded (owner_agent_tasks), then prompted as the person, with the answer's
   * shape; queued behind its current turn. The same call again (`callKey`) is the same task. Its follow starts here.
   */
  async hand(input: {
    bot: { id: string; name: string }; owner: string; draft: { id: string }; person: { id: string; name: string };
    builderAgent: string; builderRequest: string | null; task: string; words: string | null; callKey: string | null;
  }): Promise<{ task: OwnerTask; queuedBehind: number; again: boolean }> {
    const { db } = this.config;
    if (input.callKey) {
      const { rows: [known] } = await db.query("select * from owner_agent_tasks where call_key = $1", [input.callKey]);
      if (known) return { task: rowTask(known), queuedBehind: 0, again: true };
    }
    const agent = await this.ensure(input.owner, input.bot.id, input.draft);
    const id = `ot_${input.callKey ? createHash("sha256").update(input.callKey).digest("hex").slice(0, 32) : randomBytes(16).toString("hex")}`;
    const { rows: [ahead] } = await db.query("select count(*)::int as n from owner_agent_tasks where agent = $1 and status in ('queued', 'running')", [agent]);
    const { rows: [row] } = await db.query(`
      insert into owner_agent_tasks (id, bot, agent, person, builder_agent, builder_request, call_key, request, notice, task, words)
      values ($1, $2, $3, $4, $5, $6, $7, $1, $1 || '_answer', $8, $9)
      on conflict (id) do update set id = excluded.id returning *`,
      [id, input.bot.id, agent, input.person.id, input.builderAgent, input.builderRequest, input.callKey, input.task, input.words]);
    const task = rowTask(row);
    const text = ownerBrief({ bot: input.bot.name, person: input.person, owner: input.person.id === input.owner, words: input.words, task: input.task });
    try {
      await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/prompt`, {
        text, requestId: task.request, from: { id: input.person.id, name: input.person.name }, output: OWNER_OUTPUT, metadata: { owner_task: task.id },
      }, CALL_MS, "send the brief to the bot's owner agent");
    } catch (error) {
      // A lost answer may still be a brief camelRun took: the follow reads its run, and a refusal (a 4xx) ends it.
      const status = (error as { status?: number }).status;
      if (status && status >= 400 && status < 500) {
        await db.query("update owner_agent_tasks set status = 'failed', state = 'delivered', error = $2, ended_at = now(), delivered_at = now() where id = $1", [task.id, (error as Error).message.slice(0, 500)]);
        throw error;
      }
    }
    console.log(JSON.stringify({ type: "owner_task_sent", task: task.id, bot: input.bot.id, agent, person: input.person.id, queuedBehind: ahead.n }));
    this.follow(task.id);
    return { task, queuedBehind: ahead.n, again: false };
  }

  /** Follow a task in this process until its answer is delivered (the sweep picks up one a node lost). */
  follow(id: string) {
    if (this.following.has(id)) return;
    this.following.add(id);
    const until = Date.now() + (this.config.followMs ?? 2 * OWNER_LIMITS.maxSeconds * 1000);
    void (async () => {
      try {
        while (Date.now() < until) {
          const done = await this.step(id, 20);
          if (done) return;
        }
      } catch (error) {
        console.error(JSON.stringify({ type: "owner_task_follow_failed", task: id, error: (error as Error).message }));
      } finally {
        this.following.delete(id);
      }
    })();
  }

  /**
   * One look at a task: its run read (waiting up to `waitSeconds` while it runs), its end recorded, its answer
   * delivered to the camel-builder that asked. True once it needs nothing more.
   */
  async step(id: string, waitSeconds = 0): Promise<boolean> {
    const { db } = this.config;
    const { rows: [row] } = await db.query("select * from owner_agent_tasks where id = $1", [id]);
    if (!row || row.state === "delivered" || row.state === "undelivered") return true;
    if (row.state === "sent") {
      let record: RequestRecord | null = null;
      try {
        record = await this.config.call("GET", `/v1/agents/${encodeURIComponent(row.agent)}/requests/${encodeURIComponent(row.request)}${waitSeconds ? `?wait=${waitSeconds}` : ""}`, undefined, (waitSeconds + 10) * 1000, "read the owner agent's run") as RequestRecord;
      } catch (error) {
        if ((error as { status?: number }).status !== 404) throw error;
      }
      if (!record) {
        // Never taken (a prompt lost on its way): an hour on, it is given up on.
        if (Date.now() - new Date(row.created_at).getTime() > 3_600_000) {
          await db.query("update owner_agent_tasks set status = 'failed', state = 'ended', error = 'The brief never reached the owner agent', ended_at = now() where id = $1 and state = 'sent'", [id]);
        } else {
          if (waitSeconds) await new Promise(resolve => setTimeout(resolve, 1_000));
          return false;
        }
      } else if (record.state === "running" || record.state === "queued") {
        if (row.status === "queued" && record.state === "running") await db.query("update owner_agent_tasks set status = 'running' where id = $1 and status = 'queued'", [id]);
        return false;
      } else {
        const { status, answer, costUsd } = answerOf(record);
        const output = answer.status === "completed" ? answer : null;
        await db.query(`update owner_agent_tasks set state = 'ended', status = $2, output = $3, error = $4, cost_usd = $5, ended_at = now(),
            saved_hash = case when ($3::jsonb ->> 'saved')::boolean then (select saved_hash from app_bots where bot = owner_agent_tasks.bot) end
          where id = $1 and state = 'sent'`, [id, status, JSON.stringify(answer), typeof answer.error === "string" ? answer.error : null, costUsd]);
        const objective = typeof output?.objective === "string" ? output.objective.replace(/\s+/g, " ").trim().slice(0, 200) : "";
        if (objective) await db.query("update bot_owner_agents set objective = $2, objective_at = now() where bot = $1", [row.bot, objective]);
        console.log(JSON.stringify({ type: "owner_task_ended", task: id, bot: row.bot, status, costUsd }));
      }
    }
    return this.deliver(id);
  }

  /** An ended task's answer, sent to the camel-builder that asked as its own run (`notice`, so sent once). */
  private async deliver(id: string): Promise<boolean> {
    const { db } = this.config;
    const { rows: [row] } = await db.query(`select t.*, d.name, t.created_at < now() - interval '${DELIVER_FOR}' as stale
      from owner_agent_tasks t left join discord_bots d using (bot) where t.id = $1`, [id]);
    if (!row || row.state !== "ended") return true;
    const answer = row.output ?? { status: "failed", error: row.error ?? "it ended without an answer" };
    try {
      await this.config.call("POST", `/v1/agents/${encodeURIComponent(row.builder_agent)}/prompt`, {
        text: ownerAnswerBlock(row.name ?? row.bot, answer), requestId: row.notice, from: { id: row.person, name: `@${row.name ?? row.bot}'s owner agent` }, metadata: { owner_task: id },
      }, CALL_MS, "give camel-builder the owner agent's answer");
    } catch (error) {
      const status = (error as { status?: number }).status;
      console.error(JSON.stringify({ type: "owner_task_delivery_failed", task: id, status: status ?? null, error: (error as Error).message.slice(0, 300) }));
      if (row.stale || (status && status >= 400 && status < 500 && status !== 409 && status !== 429)) {
        await db.query("update owner_agent_tasks set state = 'undelivered' where id = $1 and state = 'ended'", [id]);
        return true;
      }
      return false;
    }
    await db.query("update owner_agent_tasks set state = 'delivered', delivered_at = now() where id = $1 and state = 'ended'", [id]);
    return true;
  }

  /** Every open task this process doesn't follow, looked at once (a node's timer): what a lost node left goes on. */
  async sweep(): Promise<void> {
    const { rows } = await this.config.db.query("select id from owner_agent_tasks where state in ('sent', 'ended') order by created_at limit 200");
    for (const { id } of rows) {
      if (this.following.has(id)) continue;
      try { await this.step(id); }
      catch (error) { console.error(JSON.stringify({ type: "owner_task_sweep_failed", task: id, error: (error as Error).message })); }
    }
  }

  /** Whether the bot's owner agent works on a brief now (running or queued), as camelRun and the tasks say. */
  async busy(bot: string): Promise<boolean> {
    const { rows: [row] } = await this.config.db.query(`select a.agent, exists (select 1 from owner_agent_tasks t where t.bot = a.bot and t.state = 'sent') as open
      from bot_owner_agents a where a.bot = $1 and a.retired_at is null`, [bot]);
    if (!row) return false;
    if (row.open) return true;
    try {
      const found = await this.config.call("GET", `/v1/agents/${encodeURIComponent(row.agent)}`, undefined, 5_000, "read the owner agent") as { busy?: boolean; queuedRuns?: number };
      return found.busy === true || (found.queuedRuns ?? 0) > 0;
    } catch (error) {
      if ((error as { status?: number }).status === 404) return false;
      throw error;
    }
  }

  /** A preview run an owner agent made in a brief's run: kept with that brief. */
  async recordPreview(agent: string, request: string | undefined, run: number) {
    if (!request) return;
    await this.config.db.query("update owner_agent_tasks set preview_runs = array_append(coalesce(preview_runs, '{}'), $3::int) where agent = $1 and request = $2", [agent, request, run]);
  }

  /** The brief an owner agent's run is for (its tools' calls carry their run's id): who asked, or null. */
  async taskOfRun(agent: string, request: string | undefined): Promise<{ id: string; person: string } | null> {
    if (!request) return null;
    const { rows: [row] } = await this.config.db.query("select id, person from owner_agent_tasks where agent = $1 and request = $2", [agent, request]);
    return row ? { id: row.id, person: row.person } : null;
  }

  /** The tasks camel-builder's run `request` handed over (or the run that resumed it), in order. */
  async handedBy(requests: readonly string[]): Promise<OwnerTask[]> {
    if (!requests.length) return [];
    const { rows } = await this.config.db.query("select * from owner_agent_tasks where builder_request = any($1) order by created_at, id", [requests]);
    return rows.map(rowTask);
  }

  /** A bot's activity (GET /api/bots/:id/activity): its owner agent's objective, and its briefs, newest first, the open ones with their place in its queue. */
  async activity(bot: string, limit = 50) {
    const { db } = this.config;
    const [{ rows: [agent] }, { rows }] = await Promise.all([
      db.query("select agent, objective, objective_at, created_at, retired_at from bot_owner_agents where bot = $1", [bot]),
      db.query(`select t.*, u.name as person_name,
          (select array_agg(distinct x.person) from owner_agent_tasks x where x.bot = t.bot and x.released_version = t.released_version) as released_for
        from owner_agent_tasks t left join users u on u.id = t.person where t.bot = $1 order by t.created_at desc, t.id desc limit $2`, [bot, limit]),
    ]);
    const open = rows.filter(row => row.status === "queued" || row.status === "running").reverse();
    return {
      ownerAgent: agent ? { since: agent.created_at.toISOString(), retired: agent.retired_at !== null, objective: agent.objective ?? null, objectiveAt: agent.objective_at?.toISOString() ?? null } : null,
      briefs: rows.map(row => ({
        id: row.id as string, status: row.status as string,
        queuePosition: open.findIndex(entry => entry.id === row.id) >= 0 ? open.findIndex(entry => entry.id === row.id) + 1 : null,
        requester: { id: row.person as string, name: (row.person_name as string | null) ?? null },
        builderAgent: row.builder_agent as string,
        words: (row.words as string | null) ?? null, brief: row.task as string,
        summary: typeof row.output?.summary === "string" ? row.output.summary : null,
        questions: Array.isArray(row.output?.questions) ? row.output.questions.map(String) : [],
        error: (row.error as string | null) ?? null,
        previewRuns: (row.preview_runs as number[] | null) ?? [], savedHash: (row.saved_hash as string | null) ?? null,
        releasedVersion: (row.released_version as number | null) ?? null,
        releasedFor: row.released_version === null ? [] : (row.released_for as string[] | null) ?? [],
        createdAt: row.created_at.toISOString(), endedAt: row.ended_at?.toISOString() ?? null,
      })),
    };
  }

  /** Stop the bot's owner agent's running brief, for someone who may edit the bot; queued briefs stay. */
  async stop(agent: string): Promise<void> {
    await this.config.call("POST", `/v1/agents/${encodeURIComponent(agent)}/abort`, { queued: "keep" }, CALL_MS, "stop the owner agent");
  }

  /** An operator's retire: the bot goes back to camel-builder's own path; the agent and its conversation stay. */
  async retire(bot: string, by: string): Promise<boolean> {
    const { rowCount } = await this.config.db.query("update bot_owner_agents set retired_at = now(), retired_by = $2 where bot = $1 and retired_at is null", [bot, by]);
    return !!rowCount;
  }

  /** A bot is being deleted: its owner agent goes, in camelRun (its rows go with the bot). */
  async remove(bot: string) {
    const { rows: [row] } = await this.config.db.query("select agent from bot_owner_agents where bot = $1", [bot]);
    if (!row) return;
    try { await this.config.call("DELETE", `/v1/agents/${encodeURIComponent(row.agent)}`, undefined, CALL_MS, "delete the owner agent"); }
    catch (error) { if ((error as { status?: number }).status !== 404) throw error; }
    await this.config.db.query("delete from bot_owner_agents where bot = $1", [bot]);
  }
}
