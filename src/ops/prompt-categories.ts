import type { Db } from "../db.ts";
import type { Claim, Ownership } from "../storage/index.ts";
import { opsEvent } from "./events.ts";

/**
 * The category graph of what people ask for (docs/operations/observability.md, "What people ask for"): every starting
 * prompt gets one node of a graph, by the decision model (camelRun's `POST /v1/decisions`, TypeSafe's Jev through
 * OpenRouter), and the counts per node and day are the graph's figures. Every 15 minutes, on whichever node holds the
 * `ops:categories` lease, the prompts not categorized yet are asked about in batches (up to 100 states a call).
 *
 * Two reads make a starting prompt: an idea a `/new?prompt=` link carried (`bot_ideas.prompt`), and the first message a
 * person sent their camel-builder (`builder_agents`, read forward from `prompt_agents`' cursor: the opening, never the
 * rest of the conversation). The link ideas alone measure our own pages' prompts; the openings are what people actually
 * typed into the builder, which is what the templates are judged on.
 *
 * What it reads, as the founder approved (2026-11-01): the idea's text as its link carried it. Nothing else: not who
 * wrote it, nor their bot, nor their conversation, and no job reads builder conversations. The text is sent to the decision model and kept nowhere: a row keeps
 * the node, how sure the model was and when (prompt_categorized), never the words. camelRun bills the decisions to the
 * node's key under a monthly cap of its own (ops_state 'prompt_category_spend'), never to a bot's or its owner's budget.
 *
 * The model is a typed classifier, not a chat model: it picks an option and says how sure it is, so the graph's numbers
 * are counts of answers, and a low `fits` is the signal that a node is missing (someone writes one, and the next round
 * uses it). The instructions name what each option is for; they are the graph's own descriptions.
 */
export const CATEGORY_ACTOR = "ops:categories";
/** The decision model: a pinned version, as camelRun prices and answers it (`DECISION_MODEL`). */
export const CATEGORY_MODEL = "typesafe/jev-1.14";

/** Every limit, in one place; docs/operations/observability.md explains each. */
export const CATEGORY_LIMITS = Object.freeze({
  intervalMs: 15 * 60_000,
  /** Prompts a round: 100 states a decision call, so 5 calls at most. The first rounds take the backlog 7 days deep. */
  perRound: 500,
  /** Ideas are kept 7 days (src/api/ideas.ts), so a round reads no older ones, and a backlog is at most that. */
  lookbackDays: 7,
  /** Builder conversations a round opens (one history read each), and pages one may need before it is given up on. */
  agentsPerRound: 50,
  agentPages: 3,
  /** Messages a history page asks for: a first page of whole turns is a handful. */
  agentPageMessages: 20,
  /** The month's own cap: the decisions are about $0.0001 a prompt, so $5 is tens of thousands of them. */
  monthlyUsd: 5,
  /** How long a row of prompt_categorized is kept once its day's counts are written: it is only how a prompt is not read twice. */
  sampleDays: 30,
  /** The stored words of an idea the model reads: the column's own limit (2,000). */
  stateChars: 2_000,
  /** Jev answers in 70-500 ms; a batch of 100 has taken under 20 s. */
  timeoutMs: 120_000,
});

/** A node of the graph as the dashboard has it: its counts in the window, and its children's under it. */
export interface CategoryNode {
  slug: string; label: string; parent: string | null; description: string; seeded: boolean; retired: boolean;
  /** Prompts put in it in the window, and the ones the model was unsure fit the graph (fits < 0.5). */
  prompts: number; unsure: number; confidence: number | null;
  /** By source: ideas, and builder conversations when those are read too. */
  sources: Record<string, number>;
  children: CategoryNode[];
}

/** One round's outcome, for the log and the tests. */
export interface CategoryRound {
  /** Ideas it read and had answered; the decisions they cost. */
  categorized: number; failed: number; spentUsd: number; capped: boolean;
  /** Ended early: the job was stopped (a drain), or this node lost its lease. */
  stopped: boolean;
}

export interface CategoryOptions {
  db: Db;
  ownership: Ownership;
  /** camelRun's origin and the node's key: what the decisions are billed to, never a bot's or its owner's budget. */
  url: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  intervalMs?: number;
  perRound?: number;
  /** Builder conversations a round opens (one history read each); CATEGORY_LIMITS.agentsPerRound without it. */
  agentsPerRound?: number;
  monthlyUsd?: number;
  /** The clock, in ms (tests move it). */
  now?: () => number;
}

/** One prompt due a category: its ref (how it is never read twice), its words, its day, and which read it came from. */
export interface DuePrompt { ref: string; prompt: string; day: string; source: "idea" | "builder" }
/** An idea's turn in that queue. */
type DueIdea = DuePrompt & { source: "idea" };

/** Whether a slug is a node's (letters, digits, `_`: what the decision model can choose, and an option's name). */
export const isSlug = (slug: string) => /^[a-z0-9_]{1,64}$/.test(slug);

/**
 * The same graph the migration seeds, read from its SQL: the categories docs and the offline analysis use, without a
 * database (migrations/202611011928_prompt_categories.sql is the one source). A row that does not parse is left out.
 */
export function seedCategories(sql: string): Array<{ slug: string; label: string; parent: string | null; description: string }> {
  const rows = [...sql.matchAll(/\('([a-z0-9_]{1,64})', '((?:[^']|'')+)', (null|'[a-z0-9_]{1,64}'), '((?:[^']|'')*)', true\)/g)];
  return rows.map(([, slug, label, parent, description]) => ({
    slug: slug!, label: label!.replace(/''/g, "'"), parent: parent === "null" ? null : parent!.replace(/'/g, ""), description: description!.replace(/''/g, "'"),
  }));
}

/**
 * The graph's nodes: the seeded rows, and any a person added. A retired node is not an option (nothing is put in it);
 * its days' counts still show under its name, in `categoryGraph` alone.
 */
export async function categories(db: Db, options: { includeRetired?: boolean } = {}): Promise<Array<{ slug: string; label: string; parent: string | null; description: string; seeded: boolean; retired: boolean }>> {
  const { rows } = await db.query(`select slug, label, parent, description, seeded, retired_at is not null as retired
    from prompt_categories ${options.includeRetired ? "" : "where retired_at is null"} order by parent nulls first, slug`);
  return rows;
}

/** The month's spend on the decisions (ops_state 'prompt_category_spend'), and its cap. */
export async function categorySpend(db: Db, now = new Date()): Promise<{ month: string; spent_usd: number; cap_usd: number }> {
  const month = now.toISOString().slice(0, 7);
  const { rows: [row] } = await db.query("select value from ops_state where key = 'prompt_category_spend'");
  let kept: { month?: string; usd?: number; capUsd?: number } = {};
  try { kept = row ? JSON.parse(row.value) : {}; } catch { /* rewritten next round */ }
  return { month, spent_usd: kept.month === month ? Math.round(Number(kept.usd ?? 0) * 1e6) / 1e6 : 0, cap_usd: Number(kept.capUsd ?? CATEGORY_LIMITS.monthlyUsd) };
}

/** Add `usd` to the month's spend (a new month starts at it), with the cap it is held to. */
async function addSpend(db: Db, month: string, usd: number, capUsd: number) {
  // Read and written in one statement, so two nodes never lose each other's dollars.
  await db.query(`
    insert into ops_state (key, value, updated_at) values ('prompt_category_spend', jsonb_build_object('month', $1::text, 'usd', $2::numeric, 'capUsd', $3::numeric)::text, now())
    on conflict (key) do update set updated_at = now(), value = jsonb_build_object('month', $1::text, 'capUsd', $3::numeric, 'usd', $2::numeric
      + case when ops_state.value::jsonb->>'month' = $1 then coalesce((ops_state.value::jsonb->>'usd')::numeric, 0) else 0 end)::text`, [month, usd, capUsd]);
}

/**
 * The ideas not categorized yet, oldest first. `bot_ideas` keeps 7 days; a newer one is due at once, and one whose bot
 * was deleted is still an idea (that is what the person asked for).
 */
export async function dueIdeas(db: Db, limit: number, now = new Date()): Promise<DuePrompt[]> {
  const { rows } = await db.query(`
    select i.id, i.prompt, to_char(i.created_at at time zone 'utc', 'YYYY-MM-DD') as day
    from bot_ideas i
    where i.created_at > $3::timestamptz - make_interval(days => $2)
      and not exists (select 1 from prompt_categorized c where c.ref = 'idea:' || i.id)
    order by i.created_at, i.id limit $1`, [limit, CATEGORY_LIMITS.lookbackDays, now.toISOString()]);
  return rows.map(row => ({ ref: `idea:${row.id}`, prompt: String(row.prompt ?? "").slice(0, CATEGORY_LIMITS.stateChars), day: row.day, source: "idea" as const }));
}

/** A builder agent whose opening the job has not read yet, and where to read from: `pages` caps conversations whose own opening is gone. */
export interface DueAgent { agent: string; cursor: number; pages: number }

/**
 * The builder conversations still due an opening, the longest-ago read first: from `builder_agents` (every person's
 * camel-builder), with how far into its history the job already read. A conversation given up on (its own opening is not
 * in the first `CATEGORY_LIMITS.agentPages` pages: a resumed chat whose earlier history went) is not due again.
 */
export async function dueAgents(db: Db, limit: number): Promise<DueAgent[]> {
  const { rows } = await db.query(`
    select b.agent, coalesce(p.cursor, 0)::int as cursor, coalesce(p.pages, 0)::int as pages
    from builder_agents b left join prompt_agents p on p.agent = b.agent
    where p.found is not true and coalesce(p.pages, 0) < $2
    order by p.read_at nulls first, b.agent limit $1`, [limit, CATEGORY_LIMITS.agentPages]);
  return rows.map(row => ({ agent: row.agent, cursor: row.cursor, pages: row.pages }));
}

/** The notices camelRun writes into a conversation; a person's own message never starts with a tag. */
const NOTICE = /^<[a-z][a-z0-9-]*>/i;

/** A history message's text, in the shapes camelRun sends it (a string, or parts of them). */
export function messageText(message: any): string {
  const content = message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((part: any) => part?.type === "text" && typeof part.text === "string").map((part: any) => part.text).join("\n");
}

/**
 * The person's opening message in a page of their conversation: the first user message that is their own, skipping the
 * notices camelRun writes in. `assistantBefore` counts the replies before it (0: the page holds the conversation's
 * start, which is what the graph keeps).
 */
export function openingMessage(entries: Array<{ index: number; message: any }>): { index: number; prompt: string; at: string | null; assistantBefore: number } | null {
  let assistantBefore = 0;
  for (const entry of entries) {
    const message = entry.message;
    if (message?.role === "assistant") { assistantBefore++; continue; }
    if (message?.role !== "user") continue;
    const text = messageText(message).trim();
    if (!text || NOTICE.test(text)) continue;
    const at = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? new Date(message.timestamp).toISOString() : null;
    return { index: entry.index, prompt: text.slice(0, CATEGORY_LIMITS.stateChars), at, assistantBefore };
  }
  return null;
}

/**
 * The graph for the dashboard: every node with the prompts put in it in the last `days`, children nested under their
 * parents, and the prompts read so far but not categorized (the backlog a round takes).
 */
export async function categoryGraph(db: Db, days = 30): Promise<{ days: number; prompts: number; unsure: number; uncategorized: number; nodes: CategoryNode[]; spend: Awaited<ReturnType<typeof categorySpend>> }> {
  const window = Math.min(Math.max(Math.trunc(days) || 30, 1), 365);
  const [all, counts, sources, backlog, spend] = await Promise.all([
    // A retired node keeps its counts: it is still where those prompts went, and nothing is put in it any more.
    categories(db, { includeRetired: true }),
    db.query(`
      select slug, sum(prompts)::int as prompts, sum(unsure)::int as unsure,
        case when sum(prompts) > 0 then (sum(confidence * prompts) / sum(prompts))::float end as confidence
      from prompt_category_days where day > (now() at time zone 'utc')::date - $1::int group by slug`, [window]),
    // By source, summed over the window's days: a day's own row per (node, source), or one arbitrary day's value.
    db.query(`
      select slug, jsonb_object_agg(source, n) as sources from (
        select slug, source, sum(prompts)::int as n from prompt_category_days
        where day > (now() at time zone 'utc')::date - $1::int group by slug, source
      ) per group by slug`, [window]),
    // What the job can still read: an older idea is outside its 7 days, so not a backlog that will drain.
    db.query(`select count(*)::int as n from bot_ideas i
      where i.created_at > now() - make_interval(days => $1)
        and not exists (select 1 from prompt_categorized c where c.ref = 'idea:' || i.id)`, [CATEGORY_LIMITS.lookbackDays]),
    categorySpend(db),
  ]);
  const sourcesBySlug = new Map<string, Record<string, number>>(sources.rows.map(row => [row.slug, row.sources as Record<string, number>]));
  const byslug = new Map<string, CategoryNode>(all.map(node => [node.slug, { ...node, prompts: 0, unsure: 0, confidence: null, sources: {}, children: [] }]));
  for (const row of counts.rows) {
    const node = byslug.get(row.slug);
    if (!node) continue;
    node.prompts = row.prompts;
    node.unsure = row.unsure;
    node.confidence = row.confidence === null ? null : Math.round(Number(row.confidence) * 100) / 100;
    node.sources = sourcesBySlug.get(row.slug) ?? {};
  }
  const roots: CategoryNode[] = [];
  for (const node of byslug.values()) {
    const parent = node.parent ? byslug.get(node.parent) : undefined;
    if (parent) parent.children.push(node); else roots.push(node);
  }
  // A node's figures are its own (what fits a child is the child's), so the totals sum every node once.
  const total = [...byslug.values()].reduce((sum, node) => sum + node.prompts, 0);
  const unsure = [...byslug.values()].reduce((sum, node) => sum + node.unsure, 0);
  return { days: window, prompts: total, unsure, uncategorized: backlog.rows[0]?.n ?? 0, nodes: roots, spend };
}

/**
 * What one decision call asks about a batch of ideas: the choice, and whether the graph covers it at all. The noul names
 * the options too: a decision model answers each question against the state, so a `fits` that never sees them could not
 * say whether one covers the idea.
 */
export function questions(nodes: Array<{ slug: string; label: string; description: string }>) {
  const criteria = Object.fromEntries(nodes.map(node => [node.slug, node.description ? `${node.label}: ${node.description}` : node.label]));
  const listed = nodes.map(node => node.label).join(", ");
  return {
    category: {
      type: "choice" as const,
      instructions: "This is what a person asked a Discord bot to be or do, in their own words. Pick the option that covers it best.",
      criteria,
    },
    fits: {
      type: "noul" as const,
      instructions: `One of these options covers the idea: ${listed}.`,
      criteria: { true: "One option names this kind of bot or its main feature.", false: "It is a different kind of bot, or a mix the options do not cover." },
    },
  };
}

/**
 * The categories every 15 minutes on whichever node holds the `ops:categories` lease; the others skip their turn. Its own
 * lease, so a decision call never holds up the watcher's rounds or the profiler's.
 */
export class PromptCategorizer {
  private readonly options: CategoryOptions;
  private claim?: Claim;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<CategoryRound | undefined>;
  /** Set by `stop`: a running round ends at its next batch, and a call in flight is abandoned. */
  private stopped = false;
  private abort?: AbortController;
  /** The last time a failure was logged: once a round, not every 15 minutes for the same cause (the profiler's way). */
  private complainedAt = -Infinity;

  constructor(options: CategoryOptions) { this.options = options; }

  /** The month's cap: one that isn't a number of dollars is none at all (fails closed). */
  get monthlyUsd() {
    const usd = this.options.monthlyUsd ?? CATEGORY_LIMITS.monthlyUsd;
    return Number.isFinite(usd) && usd >= 0 ? usd : 0;
  }

  private now() { return this.options.now?.() ?? Date.now(); }

  start() {
    this.stopped = false;
    this.timer ??= setInterval(() => void this.run(), this.options.intervalMs ?? CATEGORY_LIMITS.intervalMs);
    this.timer.unref();
  }

  /** Stop: no more rounds, a running one ends at its next batch, and a call in flight is abandoned. */
  stop() {
    this.stopped = true;
    this.abort?.abort();
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The round in flight, for a drain to await before the database and the lease go (as the watcher's `settled`). */
  settled(): Promise<CategoryRound | undefined> {
    return this.running ?? Promise.resolve(undefined);
  }

  /** A failure logged at most once an hour: a missing key or a bad node would otherwise log every round. */
  private complain(line: Record<string, unknown>) {
    const now = this.now();
    if (now - this.complainedAt < 3_600_000) return;
    this.complainedAt = now;
    console.error(JSON.stringify(line));
  }

  /** One round, if this node holds (or can take) the lease; undefined when another node does, or once stopped. */
  run(): Promise<CategoryRound | undefined> {
    return this.running ??= this.round().catch(error => {
      console.error(JSON.stringify({ type: "prompt_categories_failed", error: (error as Error).message }));
      return undefined;
    }).finally(() => { this.running = undefined; });
  }

  /** Whether this round may go on to its next batch: not stopped, and this node still holds the lease. */
  private holding() {
    return !this.stopped && !!this.claim && this.options.ownership.holds(this.claim);
  }

  private async round(): Promise<CategoryRound | undefined> {
    const { db, ownership } = this.options;
    if (this.stopped) return undefined;
    if (!this.claim || !ownership.holds(this.claim)) {
      const taken = await ownership.acquire(CATEGORY_ACTOR);
      if (!("claim" in taken)) return undefined;
      this.claim = taken.claim;
    }
    const done: CategoryRound = { categorized: 0, failed: 0, spentUsd: 0, capped: false, stopped: false };
    const nodes = (await categories(db)).map(({ slug, label, description }) => ({ slug, label, description }));
    if (!nodes.length) return done;
    const cap = this.monthlyUsd;
    const now = new Date(this.now());
    const month = now.toISOString().slice(0, 7);
    // Written each round, so the tool shows the cap, and a new month starts at nothing.
    await addSpend(db, month, 0, cap);
    let spent = (await categorySpend(db, now)).spent_usd;
    const perRound = this.options.perRound ?? CATEGORY_LIMITS.perRound;
    this.abort = new AbortController();
    const due: DuePrompt[] = [...await dueIdeas(db, perRound, now), ...await this.openings(db, this.options.agentsPerRound ?? CATEGORY_LIMITS.agentsPerRound)];
    // The samples' own rows go once a round, not once a batch: the delete is housekeeping, not part of a call.
    if (due.length) await db.query("delete from prompt_categorized where at < now() - make_interval(days => $1)", [CATEGORY_LIMITS.sampleDays]);
    for (let start = 0; start < due.length; start += 100) {
      if (!this.holding()) { done.stopped = true; break; }
      const batch = due.slice(start, start + 100);
      // Characters at 3 a token, with the questions each item carries and the call's own room: the same shape as
      // camelRun's estimate, never under it.
      const estimate = batch.reduce((total, idea) => total + idea.prompt.length / 3 + askedChars(nodes) + 50, 0) * 0.042 / 1_000_000;
      // Before a call that could pass the cap: the round ends, and the month's next rounds do nothing more.
      if (spent + estimate > cap) {
        done.capped = true;
        this.complain({ type: "prompt_categories_capped", month, spentUsd: spent, capUsd: cap });
        break;
      }
      // The call, apart from the write: what camelRun charged is recorded even if Postgres then fails, and a failed
      // write is not mistaken for camelRun refusing (which would ask again for prompts already paid for).
      let answered: Awaited<ReturnType<PromptCategorizer["ask"]>>;
      try {
        answered = await this.ask(batch, nodes);
      } catch (error) {
        this.complain({ type: "prompt_categories_ask_failed", error: (error as Error).message });
        done.failed += batch.length;
        break;
      }
      if (answered.costUsd > 0) {
        await addSpend(db, month, answered.costUsd, cap).catch(error =>
          this.complain({ type: "prompt_categories_spend_failed", usd: answered.costUsd, error: (error as Error).message }));
      }
      spent += answered.costUsd;
      done.spentUsd += answered.costUsd;
      done.categorized += answered.written;
      done.failed += answered.failed;
    }
    if (done.categorized) {
      void opsEvent(db, "prompt_categories_run", null,
        { categorized: done.categorized, failed: done.failed, usd: Math.round(done.spentUsd * 1e6) / 1e6 }, null).catch(() => {});
    }
    return done;
  }

  /**
   * The openings of the builder conversations due: each person's first message to camel-builder, read from camelRun's
   * history from where the job got to (`after`), one page a conversation a round. Only the opening is kept: a
   * conversation whose own opening is not in its first `agentPages` pages is given up on.
   */
  private async openings(db: Db, limit: number): Promise<DuePrompt[]> {
    const kept: DuePrompt[] = [];
    for (const due of await dueAgents(db, limit)) {
      if (!this.holding()) break;
      const page = await this.history(due.agent, due.cursor).catch(error => {
        this.complain({ type: "prompt_categories_history_failed", agent: due.agent, error: (error as Error).message });
        return null;
      });
      if (!page) continue;
      const opening = openingMessage(page.entries ?? []);
      // Forward: the next read starts where this page ended, or at the conversation's end.
      const next = typeof page.nextAfter === "number" ? page.nextAfter : due.cursor + (page.entries?.length ?? 0);
      // A page of a conversation that began earlier (a resumed chat): its opening is not here, so the cursor moves on.
      const pageIsStart = !opening || opening.assistantBefore === 0 ? true : false;
      await db.query(`insert into prompt_agents (agent, cursor, found, pages, read_at) values ($1, $2, $3, $4, now())
        on conflict (agent) do update set cursor = excluded.cursor, found = prompt_agents.found or excluded.found,
          pages = prompt_agents.pages + 1, read_at = now()`,
        [due.agent, next, !!(opening && pageIsStart), due.pages + 1]);
      if (!opening || !pageIsStart) continue;
      kept.push({
        ref: `builder:${due.agent}:${opening.index}`, prompt: opening.prompt,
        day: (opening.at ?? new Date(this.now()).toISOString()).slice(0, 10), source: "builder",
      });
    }
    return kept;
  }

  /** A page of one agent's history going forward from `after` (`GET /v2/agents/:id/history`). */
  private async history(agent: string, after: number) {
    const base = this.options.url.replace(/\/+$/, "").replace(/\/v2$/, "");
    const response = await (this.options.fetch ?? globalThis.fetch)(
      new URL(`/v2/agents/${encodeURIComponent(agent)}/history?after=${after}&limit=${CATEGORY_LIMITS.agentPageMessages}`, base), {
      headers: { authorization: `Bearer ${this.options.apiKey}` },
      signal: this.abort ? AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`camelRun answered ${response.status} for ${agent}'s history`);
    const page = await response.json() as {
      entries?: Array<{ index: number; message: any }>;
      messages?: Array<{ seq: number; role: string; createdAt: number; content?: { text?: string; meta?: { v1?: any } } }>;
      nextAfter?: number;
      total?: number;
    };
    if (Array.isArray(page.entries)) return page;
    const messages = page.messages ?? [];
    return {
      entries: messages.map(m => ({
        index: m.seq,
        message: m.content?.meta?.v1 ?? { role: m.role, content: m.content?.text ?? "", timestamp: m.createdAt },
      })),
      nextAfter: page.nextAfter,
      total: page.total,
    };
  }

  /**
   * One decision call for a batch: each idea's node, and how sure the model was. A row is written only for an answered
   * idea, so a failed one is read next round; a node the model invented (never the graph's) is `other`.
   */
  private async ask(batch: DuePrompt[], nodes: Array<{ slug: string; label: string; description: string }>) {
    const slugs = new Set(nodes.map(node => node.slug));
    // A node the model invented is never the graph's: it goes to `other`, which the graph always has.
    const fallback = nodes.find(node => node.slug === "other")?.slug ?? nodes[0]!.slug;
    const asked = questions(nodes);
    const body = {
      items: batch.map(idea => ({ state: idea.prompt, questions: asked })),
      model: CATEGORY_MODEL,
      dataCollection: "deny" as const,
      // What camelRun's usage can attribute the spend to, beside the tenant, as the profiler's runs are named.
      actor: CATEGORY_ACTOR,
    };
    const base = this.options.url.replace(/\/+$/, "").replace(/\/v2$/, "");
    const response = await (this.options.fetch ?? globalThis.fetch)(new URL("/v2/decisions", base), {
      method: "POST",
      headers: { authorization: `Bearer ${this.options.apiKey}`, "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: this.abort ? AbortSignal.any([this.abort.signal, AbortSignal.timeout(CATEGORY_LIMITS.timeoutMs)]) : AbortSignal.timeout(CATEGORY_LIMITS.timeoutMs),
    });
    const answer = await response.json().catch(() => null) as any;
    if (!response.ok) {
      const why = [answer?.code, answer?.message].filter(Boolean).join(": ");
      throw new Error(`camelRun answered ${response.status}${why ? ` (${why})` : ""}`);
    }
    const results: any[] = Array.isArray(answer?.results) ? answer.results : [];
    const kept: Array<{ ref: string; source: "idea" | "builder"; day: string; slug: string; confidence: number | null; fits: number | null }> = [];
    let failed = 0;
    for (const [index, idea] of batch.entries()) {
      const result = results[index];
      const choice = result?.answers?.category;
      if (!result || result.error || !choice || typeof choice.choice !== "string") { failed++; continue; }
      // A missing or non-finite answer is no answer at all: a NaN would poison the day's average, a 0 would count as
      // "no node fits" when the question simply went unanswered.
      const confidence = Number(choice.confidence ?? choice.probabilities?.[choice.choice]);
      const fits = Number(result.answers?.fits?.noul);
      kept.push({
        ref: idea.ref, source: idea.source, day: idea.day, slug: slugs.has(choice.choice) ? choice.choice : fallback,
        confidence: Number.isFinite(confidence) ? confidence : null, fits: Number.isFinite(fits) ? fits : null,
      });
    }
    if (kept.length) {
      // The samples and their day's counts in one statement, so a round that dies between them cannot drop a prompt.
      await this.options.db.query(`
        with kept as (
          select * from unnest($1::text[], $2::text[], $3::date[], $4::text[], $5::numeric[], $6::numeric[])
            as k (ref, source, day, slug, confidence, fits)
        ), samples as (
          insert into prompt_categorized (ref, source, day, slug, confidence, fits)
          select ref, source, day, slug, confidence, fits from kept
          on conflict (ref) do nothing returning source, day, slug, confidence, fits
        )
        insert into prompt_category_days (day, slug, source, prompts, unsure, confidence)
        select day, slug, source, count(*)::int, count(*) filter (where fits < 0.5)::int, avg(confidence)
        from samples group by day, slug, source
        on conflict (day, slug, source) do update set
          prompts = prompt_category_days.prompts + excluded.prompts,
          unsure = prompt_category_days.unsure + excluded.unsure,
          confidence = case when prompt_category_days.confidence is null then excluded.confidence
            else (prompt_category_days.confidence * prompt_category_days.prompts + excluded.confidence * excluded.prompts)
              / (prompt_category_days.prompts + excluded.prompts) end`,
        [kept.map(k => k.ref), kept.map(k => k.source), kept.map(k => k.day), kept.map(k => k.slug), kept.map(k => k.confidence), kept.map(k => k.fits)]);
      // The bulk read on record, as `builder --content`'s is: what was read, how many, and never the words.
      void opsEvent(this.options.db, "ops_content_read", null, { kind: "prompt_categories", count: kept.length }, null).catch(() => {});
    }
    return { written: kept.length, failed, costUsd: Number(answer?.costUsd ?? 0) };
  }
}

/**
 * The characters of the questions one item carries: camelRun prices the state and the questions, so an estimate that
 * counted only the state would be about a quarter of the call.
 */
function askedChars(nodes: Array<{ slug: string; label: string; description: string }>) {
  return JSON.stringify(questions(nodes)).length;
}

/**
 * Whether the job runs here: only with `PROMPT_CATEGORIES=on`, on production (it reads people's words and spends
 * money, so it goes out team-first: docs/operations/staged-rollouts.md). Off everywhere else, including production,
 * until someone turns it on; `PROMPT_CATEGORIES_MONTHLY_USD` caps its month.
 */
export function promptCategoriesFromEnv(env: Record<string, string | undefined>): { settings: { monthlyUsd?: number } } | { off: string } {
  if (env.PROMPT_CATEGORIES !== "on") return { off: env.PROMPT_CATEGORIES === "off" ? "PROMPT_CATEGORIES=off" : "off until PROMPT_CATEGORIES=on (it reads people's words and spends money)" };
  let host = "";
  try { host = env.PUBLIC_URL ? new URL(env.PUBLIC_URL).hostname : ""; } catch { /* not a URL: not production */ }
  if (host !== "bots.camelai.com") return { off: `not production (${host || "no PUBLIC_URL"}): it reads production's ideas` };
  const usd = env.PROMPT_CATEGORIES_MONTHLY_USD?.trim();
  const monthlyUsd = usd ? Number(usd) : undefined;
  if (monthlyUsd !== undefined && !(Number.isFinite(monthlyUsd) && monthlyUsd >= 0)) return { off: `PROMPT_CATEGORIES_MONTHLY_USD is not a number of dollars: ${JSON.stringify(usd)}` };
  return { settings: { ...(monthlyUsd !== undefined ? { monthlyUsd } : {}) } };
}
