// The category graph of what people ask for (src/ops/prompt-categories.ts; docs/operations/observability.md, "What people
// ask for"): create-flow ideas only, each put in one node of the graph by the decision model (Jev, through camelRun's
// POST /v1/decisions), never read twice, never kept as text; counts by day and node; within its own month's cap; on
// production only by default. On Postgres, with camelRun faked at its HTTP API (tests/camelrun.ts).
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { opsHandler } from "../src/ops/api.ts";
import { opsTools } from "../src/ops/mcp.ts";
import {
  CATEGORY_LIMITS, PromptCategorizer, categories, categoryGraph, categorySpend, dueAgents, dueIdeas, isSlug, openingMessage, promptCategoriesFromEnv, questions,
} from "../src/ops/prompt-categories.ts";
import { fakeCamelRun } from "./camelrun.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

const camelRun = await fakeCamelRun();
after(() => camelRun.close());
const { pool } = await testDatabase();
const db = pool();
const ANA = "300000000000000131";
const BO = "300000000000000132";
await db.query("insert into users (id, name) values ($1, 'Ana')", [ANA]);

/** The node's lease, always this one's unless a test takes it away. */
let holding = true;
const ownership = { holds: () => holding, acquire: async () => ({ claim: { bot: "ops:categories", session: "s", epoch: 1 } }) } as any;
const categorizer = (options: { monthlyUsd?: number; perRound?: number; now?: () => number } = {}) =>
  new PromptCategorizer({ db, ownership, url: camelRun.url, apiKey: camelRun.apiKey, fetch: camelRun.fetch, ...options });

let ideas = 0;
/** A create-flow idea, as the create flow writes one (src/api/ideas.ts). */
async function idea(prompt: string, createdMinAgo = 0): Promise<string> {
  const id = `idea${++ideas}`;
  await db.query("insert into bot_ideas (id, owner, prompt, created_at) values ($1, $2, $3, now() - make_interval(mins => $4))", [id, ANA, prompt, createdMinAgo]);
  return id;
}

/** What a state names, as the option it is put in; `other` when it names nothing the graph has. */
const SLUG = (state: string) =>
  state.includes("moderation") ? "moderation" : state.includes("ticket") ? "support_tickets" : state.includes("anti-raid") ? "moderation_automod" : "other";
/** What the model answers by default: the option its words name, at $0.00003 a state. */
const defaultReply = (body: any) => {
  if (!body.items) return undefined;
  const results = body.items.map((item: any) => {
    const ordered = Object.keys(item.questions.category.criteria);
    const named = SLUG(String(item.state));
    return { answers: {
      category: { type: "choice", choice: named, confidence: 0.85, probabilities: Object.fromEntries(ordered.map((option: string) => [option, option === named ? 0.85 : 0.15 / (ordered.length - 1)])) },
      fits: { type: "noul", noul: named === "other" ? 0.1 : 0.9 },
    }, usage: { inputTokens: 500, outputTokens: 0 }, costUsd: 0.00003 };
  });
  return [200, { model: "typesafe/jev-1.14", results, usage: { inputTokens: 500 * results.length, outputTokens: 0 }, costUsd: 0.00003 * results.length, ms: 120 }] as [number, unknown];
};
camelRun.settings.decisionReply = defaultReply;

beforeEach(async () => {
  await db.query("truncate bot_ideas, prompt_categorized, prompt_category_days, prompt_agents, builder_agents, ops_events cascade");
  // The graph itself is the migration's seed: keep it, and drop only what a test added.
  await db.query("delete from prompt_categories where not seeded");
  await db.query("delete from ops_state where key = 'prompt_category_spend'");
  camelRun.decisions.length = 0;
  camelRun.heal();
  camelRun.settings.decisionReply = defaultReply;
  holding = true;
});

test("the seeded graph is what the model chooses from: a parent per node, and every slug an option's name", async () => {
  const { nodes } = await categoryGraph(db, 30);
  const slugs = nodes.flatMap(node => [node.slug, ...node.children.map(child => child.slug)]);
  for (const slug of slugs) assert.ok(isSlug(slug), slug);
  assert.ok(slugs.includes("moderation") && slugs.includes("moderation_automod") && slugs.includes("other"));
  // The template's bot is not something to ask for, so the graph has no `starter` node (the profiler's categories do).
  const asked = questions([{ slug: "moderation", label: "Moderation", description: "Warns and bans." }]);
  assert.deepEqual(Object.keys(asked), ["category", "fits"]);
  assert.deepEqual(asked.category.criteria, { moderation: "Moderation: Warns and bans." });
  // A noul needs both sides, or OpenRouter answers 400 (camelRun's wireQuestions fills in what is missing).
  assert.ok(asked.fits.criteria?.true && asked.fits.criteria?.false);
});

test("a round puts every new idea in a node, once, and keeps no words", async () => {
  await idea("a moderation bot that bans spammers");
  await idea("nothing like anything we have");
  const done = await categorizer().run();
  assert.equal(done?.categorized, 2);
  assert.equal(done?.failed, 0);
  // One call for the batch, asking for the data policy: none of a person's words is kept for training.
  assert.equal(camelRun.decisions.length, 1);
  assert.equal(camelRun.decisions[0].dataCollection, "deny");
  assert.equal(camelRun.decisions[0].items.length, 2);
  assert.equal(camelRun.decisions[0].model, "typesafe/jev-1.14");
  const { rows } = await db.query("select ref, source, slug, confidence, fits from prompt_categorized order by ref");
  assert.equal(rows.length, 2);
  assert.equal(rows[0].source, "idea");
  assert.deepEqual(rows.map(row => row.slug), ["moderation", "other"]);
  // The day's counts, and the unsure ones (fits < 0.5) apart from them.
  const graph = await categoryGraph(db, 30);
  assert.equal(graph.prompts, 2);
  assert.equal(graph.unsure, 1);
  assert.equal(graph.uncategorized, 0);
  assert.equal(graph.spend.spent_usd, 0.00006);
  const other = graph.nodes.find(node => node.slug === "other")!;
  assert.equal(other.prompts, 1);
  assert.equal(other.unsure, 1);
  // The bulk read is recorded, once per batch, with what it read and never the words.
  const reads = await db.query("select detail from ops_events where kind = 'ops_content_read'");
  assert.deepEqual(reads.rows, [{ detail: { kind: "prompt_categories", count: 2 } }]);
  // An idea is read once: the next round has nothing due, and asks nothing.
  assert.deepEqual(await dueIdeas(db, 100), []);
  assert.deepEqual(await categorizer().run(), { categorized: 0, failed: 0, spentUsd: 0, capped: false, stopped: false });
  assert.equal(camelRun.decisions.length, 1);
});

test("a failed item is read again next round; a node the model invented is never the graph's", async () => {
  await idea("a moderation bot");
  await idea("a ticket bot");
  const first = camelRun.settings.decisionReply;
  camelRun.settings.decisionReply = body => {
    failed = true;
    const [status, answer] = first!(body) as [number, any];
    return [status, { ...answer, results: [answer.results[0], { error: { status: 502, message: "The decision failed; try again" } }] }];
  };
  let failed = false;
  const done = await categorizer().run();
  assert.ok(failed);
  assert.equal(done?.categorized, 1);
  assert.equal(done?.failed, 1);
  assert.equal((await categoryGraph(db, 30)).uncategorized, 1);
  camelRun.settings.decisionReply = first;
  // The one that failed is asked about again, alone.
  const again = await categorizer().run();
  assert.equal(again?.categorized, 1);
  assert.equal(camelRun.decisions.at(-1).items.length, 1);
  // A choice the graph does not have is `other`, never a node made up from the model's words.
  camelRun.settings.decisionReply = body => {
    const options = Object.keys((body.items[0] as any).questions.category.criteria);
    return [200, { model: "typesafe/jev-1.14", results: body.items.map(() => ({ answers: {
      category: { type: "choice", choice: "made_up_node", confidence: 0.4, probabilities: { [options[0]]: 0.4 } },
      fits: { type: "noul", noul: 0.1 },
    }, usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001 })), usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001, ms: 100 }] as [number, unknown];
  };
  await idea("something else entirely");
  await categorizer().run();
  const { rows } = await db.query("select slug from prompt_categorized where ref like 'idea:%' and at > now() - interval '1 minute' order by at desc limit 1");
  assert.equal(rows[0].slug, "other");
});

test("a refusal from camelRun stops the round after one call, and every prompt is read next round", async () => {
  for (let n = 0; n < 150; n++) await idea(`a moderation bot ${n}`);
  camelRun.settings.decisionReply = () => [400, { code: "DECISIONS_UNAVAILABLE", message: "Decisions need an OpenRouter key" }];
  const done = await categorizer().run();
  assert.equal(camelRun.decisions.length, 1);
  assert.equal(done?.categorized, 0);
  assert.equal(done?.failed, 100);
  assert.equal((await categoryGraph(db, 30)).uncategorized, 150);
  // Nothing was spent on a call that answered nothing.
  assert.equal((await categorySpend(db)).spent_usd, 0);
});

test("the month's cap stops a round before a call could pass it, and a new month starts at nothing", async () => {
  await idea("a moderation bot");
  const capped = await categorizer({ monthlyUsd: 0 }).run();
  assert.equal(capped?.capped, true);
  assert.equal(capped?.categorized, 0);
  assert.equal(camelRun.decisions.length, 0);
  assert.equal((await categoryGraph(db, 30)).uncategorized, 1);
  // A cap that isn't a number of dollars is none at all: nothing is spent.
  assert.equal(await categorizer({ monthlyUsd: Number.NaN }).monthlyUsd, 0);
  // Once the month turns, last month's dollars are not this month's.
  await categorizer({ monthlyUsd: 5 }).run();
  assert.equal((await categorySpend(db)).spent_usd, 0.00003);
  const nextMonth = new Date(Date.now() + 32 * 86_400_000);
  assert.equal((await categorySpend(db, nextMonth)).spent_usd, 0);
});

test("the counts the tool shows are by day and window, and a parent keeps its own, not its children's", async () => {
  assert.equal(camelRun.decisions.length, 0);
  camelRun.settings.decisionReply = body => [200, { model: "typesafe/jev-1.14", results: body.items.map(() => ({ answers: {
    category: { type: "choice", choice: "moderation_automod", confidence: 0.9, probabilities: { moderation_automod: 0.9 } },
    fits: { type: "noul", noul: 0.95 },
  }, usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001 })), usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001, ms: 100 }] as [number, unknown];
  await idea("an anti-raid bot");
  await categorizer().run();
  const graph = await categoryGraph(db, 1);
  const moderation = graph.nodes.find(node => node.slug === "moderation")!;
  assert.equal(moderation.prompts, 0);
  assert.equal(moderation.children.find(child => child.slug === "moderation_automod")!.prompts, 1);
  // Today's counts are in today's window, not one that started yesterday.
  assert.equal((await categoryGraph(db, 1)).prompts, 1);
  await db.query("update prompt_category_days set day = current_date - 40");
  assert.equal((await categoryGraph(db, 30)).prompts, 0);
  assert.equal((await categoryGraph(db, 90)).prompts, 1);
});

test("the ops MCP tool and the operator API answer the same graph; being off, and not production, are said", async () => {
  await idea("a moderation bot");
  await categorizer().run();
  const tool = opsTools(db, []).find(entry => entry.name === "prompt_categories")!;
  const answered = await tool.run({ days: 30 }) as any;
  // The ops MCP contract: rows, and a summary beside them (never a bare tree).
  assert.equal(answered.summary.prompts, 1);
  assert.equal(answered.summary.spend.cap_usd, CATEGORY_LIMITS.monthlyUsd);
  assert.ok(Array.isArray(answered.rows) && answered.rows.length > 5);
  // A child carries its parent's slug and how deep it sits; a parent is its own node at depth 0.
  const child = answered.rows.find((row: any) => row.slug === "moderation_automod");
  assert.equal(child.parent, "moderation");
  assert.equal(child.depth, 1);
  assert.equal(answered.rows.find((row: any) => row.slug === "moderation").depth, 0);
  // Opt-in, and production only: it reads people's words and spends money, so it goes out team-first.
  const off = (result: ReturnType<typeof promptCategoriesFromEnv>) => "off" in result ? result.off : "";
  assert.match(off(promptCategoriesFromEnv({})), /PROMPT_CATEGORIES=on/);
  assert.equal(off(promptCategoriesFromEnv({ PROMPT_CATEGORIES: "off" })), "PROMPT_CATEGORIES=off");
  assert.match(off(promptCategoriesFromEnv({ PROMPT_CATEGORIES: "on" })), /not production/);
  assert.deepEqual(promptCategoriesFromEnv({ PROMPT_CATEGORIES: "on", PUBLIC_URL: "https://bots.camelai.com", PROMPT_CATEGORIES_MONTHLY_USD: "2.5" }), { settings: { monthlyUsd: 2.5 } });
  assert.equal("off" in promptCategoriesFromEnv({ PROMPT_CATEGORIES: "on", PUBLIC_URL: "https://bots.camelai.com" }), false);
  // A cap that isn't a number of dollars turns it off rather than leaving it uncapped.
  assert.match(off(promptCategoriesFromEnv({ PROMPT_CATEGORIES: "on", PUBLIC_URL: "https://bots.camelai.com", PROMPT_CATEGORIES_MONTHLY_USD: "$20" })), /not a number of dollars/);
  // Ideas are kept 7 days (src/api/ideas.ts): an older one is not read, even uncategorized.
  await db.query("update bot_ideas set created_at = now() - interval '8 days'");
  await db.query("delete from prompt_categorized");
  assert.deepEqual(await dueIdeas(db, 100), []);
});

test("the samples read shows an idea's words, and records that it did", async () => {
  await idea("a moderation bot that bans spammers");
  await categorizer().run();
  // The job's own read is its own row; this test is about the sample read's.
  await db.query("delete from ops_events");
  const TOKEN = "a".repeat(64);
  const handler = opsHandler({ db, token: TOKEN, operator: tokenOperator(TOKEN), categories: (days: number) => categoryGraph(db, days) });
  const ask = (path: string) => handler(new Request(`http://x/ops/${path}`, { headers: { authorization: `Bearer ${TOKEN}` } }));
  const answered = await (await ask("prompt_samples?limit=5&reason=reading%20what%20people%20ask%20for"))!.json() as any;
  assert.equal(answered.ideas.length, 1);
  assert.equal(answered.ideas[0].prompt, "a moderation bot that bans spammers");
  assert.equal(answered.ideas[0].slug, "moderation");
  // The job's own content-read row is fire-and-forget (void opsEvent), so it can land after the delete above: ask only
  // for the samples read this test is about.
  const { rows } = await db.query("select subject, detail from ops_events where kind = 'ops_content_read' and detail->>'kind' = 'prompt_samples'");
  assert.deepEqual(rows, [{ subject: null, detail: { kind: "prompt_samples", count: 1, reason: "reading what people ask for" } }]);
  assert.equal((await ask("prompt_samples?limit=0"))!.status, 400);
  assert.equal((await ask("prompt_samples?limit=101"))!.status, 400);
  // A reason is required: the read is recorded, and who read it is the shared operator token.
  assert.equal((await ask("prompt_samples?limit=5"))!.status, 400);
  assert.equal((await ask("prompt_samples?limit=5&reason=%20"))!.status, 400);
  // Only the ideas the job can still read (7 days): an older one is out of its window.
  await db.query("update bot_ideas set created_at = now() - interval '8 days'");
  assert.deepEqual((await (await ask("prompt_samples?limit=5&reason=checking"))!.json() as any).ideas, []);
  // The graph itself is metadata: it can be read without recording a content read.
  await db.query("delete from ops_events");
  const graph = await (await ask("prompt_categories?days=1"))!.json() as any;
  assert.equal(graph.prompts, 1);
  assert.equal((await db.query("select 1 from ops_events where kind = 'ops_content_read'")).rowCount, 0);
});

test("a builder's first message is its opening: never a notice, never a reply", () => {
  const at = Date.UTC(2026, 10, 1, 9);
  const page = [
    { index: 0, message: { role: "system", timestamp: at, content: [{ type: "text", text: "You are camel-builder." }] } },
    { index: 1, message: { role: "user", timestamp: at, content: [{ type: "text", text: "<sdk-changed>\nThe bot SDK changed." }] } },
    { index: 2, message: { role: "user", timestamp: at, content: [{ type: "text", text: "a ticket bot with a close button" }] } },
  ];
  assert.deepEqual(openingMessage(page), { index: 2, prompt: "a ticket bot with a close button", at: new Date(at).toISOString(), assistantBefore: 0 });
  // A conversation already under way (a resumed chat) says so, so the job does not keep its opening as the start.
  assert.equal(openingMessage([{ index: 0, message: { role: "assistant", content: "What should it do?" } }, { index: 1, message: { role: "user", content: [{ type: "text", text: "a dice bot" }] } }])?.assistantBefore, 1);
  assert.equal(openingMessage([{ index: 0, message: { role: "user", content: [{ type: "text", text: "<preview-news> tried a bot" }] } }]), null);
});

/** A fetch that answers only the history reads (the job's opening), and sends everything else to the fake camelRun. */
function historyFetch(pages: Map<string, any[]>): typeof globalThis.fetch {
  return (async (input: any, init?: any) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (url.pathname.endsWith("/history")) {
      const agent = url.pathname.split("/")[3]!;
      const messages = pages.get(agent) ?? [];
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Number(url.searchParams.get("limit") ?? 20);
      const to = Math.min(after + limit, messages.length);
      return new Response(JSON.stringify({ entries: messages.slice(after, to).map((message, index) => ({ index: after + index, message })), nextAfter: to, total: messages.length }),
        { status: 200, headers: { "content-type": "application/json" } });
    }
    return camelRun.fetch(input, init);
  }) as typeof globalThis.fetch;
}

test("a round reads each builder conversation's opening once, and gives up on one whose start is gone", async () => {
  const at = Date.UTC(2026, 10, 1, 9);
  const user = (text: string) => ({ role: "user", timestamp: at, content: [{ type: "text", text }] });
  const one = "client_builderone00000000000000000000000";
  const two = "client_buildertwo00000000000000000000000";
  const pages = new Map<string, any[]>([
    [one, [user("a moderation bot with a mod log")]],
    // A resumed conversation: its first page is a reply, and the pages after it hold no opening either.
    [two, [{ role: "assistant", content: "Where were we?" }, { role: "assistant", content: "ok" }]],
  ]);
  // builder_agents is one row per person: a second conversation is another person's.
  await db.query("insert into users (id, name) values ($1, 'Bo') on conflict do nothing", [BO]);
  await db.query("insert into builder_agents (owner, agent, setup) values ($1, $2, 'test'), ($3, $4, 'test')", [ANA, one, BO, two]);

  const done = await categorizer({ perRound: 10, fetch: historyFetch(pages) } as any).run();
  // Only the first conversation has an opening on its page: the resumed one is read, marked, and kept nowhere.
  assert.equal(done?.categorized, 1, JSON.stringify(done));
  const { rows } = await db.query("select ref, source from prompt_categorized order by ref");
  assert.equal(rows.length, 1);
  assert.ok(rows.every(row => row.source === "builder"));
  assert.ok(rows.some(row => row.ref === `builder:${one}:0`));
  // Both conversations are marked read; the one whose opening is gone is given up on after its pages.
  const marks = await db.query("select agent, found, pages from prompt_agents order by agent");
  assert.deepEqual(marks.rows, [{ agent: one, found: true, pages: 1 }, { agent: two, found: false, pages: 1 }]);
  // The one given up on is not due once its pages are used up; neither is asked about again.
  await db.query("update prompt_agents set pages = $1 where agent = $2", [CATEGORY_LIMITS.agentPages, two]);
  assert.deepEqual((await dueAgents(db, 10)).map(agent => agent.agent), []);
  assert.equal((await categorizer({ perRound: 10, fetch: historyFetch(pages) } as any).run())?.categorized, 0);
});

test("a builder's opening is counted under source builder, by the day it was written", async () => {
  const agent = "client_builderthree000000000000000000000000";
  const at = Date.UTC(2026, 9, 30, 15); // two days before "now"
  const pages = new Map([[agent, [{ role: "user", timestamp: at, content: [{ type: "text", text: "an anti-raid bot" }] }]]]);
  await db.query("insert into builder_agents (owner, agent, setup) values ($1, $2, 'test') on conflict do nothing", [ANA, agent]);
  await categorizer({ fetch: historyFetch(pages) } as any).run();
  const days = await db.query("select to_char(day, 'YYYY-MM-DD') as day, source, prompts from prompt_category_days where source = 'builder'");
  assert.deepEqual(days.rows, [{ day: "2026-10-30", source: "builder", prompts: 1 }]);
});

test("two rounds racing on the same ideas count them once", async () => {
  for (let n = 0; n < 4; n++) await idea(`a moderation bot ${n}`);
  // Both nodes read the same batch before either writes: the ref's primary key is what keeps the counts honest.
  await Promise.all([categorizer().run(), categorizer().run()]);
  const { rows } = await db.query("select count(*)::int as n from prompt_categorized");
  assert.equal(rows[0].n, 4);
  const graph = await categoryGraph(db, 30);
  assert.equal(graph.prompts, 4);
});

test("a day's counts add up across rounds, and confidence is weighted by the prompts of each", async () => {
  await idea("a moderation bot");
  await categorizer().run();
  // A second round the same day, with the day's own mean: 0.85 over 1, then 0.85 again over 3.
  camelRun.settings.decisionReply = body => [200, { model: "typesafe/jev-1.14", results: body.items.map(() => ({ answers: {
    category: { type: "choice", choice: "moderation", confidence: 0.85, probabilities: { moderation: 0.85 } },
    fits: { type: "noul", noul: 0.9 },
  }, usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001 })), usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001, ms: 100 }] as [number, unknown];
  for (let n = 0; n < 3; n++) await idea(`a moderation bot ${n}`);
  await categorizer().run();
  const { rows } = await db.query("select prompts, confidence::float as c from prompt_category_days where slug = 'moderation'");
  assert.equal(rows[0].prompts, 4);
  assert.equal(Math.round(rows[0].c * 100) / 100, 0.85);
});

test("sources are summed over the days of the window, not the last day's row", async () => {
  await db.query(`insert into prompt_category_days (day, slug, source, prompts, unsure, confidence) values
    ((now() at time zone 'utc')::date, 'moderation', 'idea', 3, 1, 0.9),
    ((now() at time zone 'utc')::date - 1, 'moderation', 'idea', 5, 0, 0.8)`);
  const graph = await categoryGraph(db, 30);
  const node = graph.nodes.find(node => node.slug === "moderation")!;
  assert.deepEqual(node.sources, { idea: 8 });
  // The window's confidence is over the prompts, not the mean of two daily means ((0.9 + 0.8) / 2 = 0.85 here anyway).
  await db.query("update prompt_category_days set confidence = 0.1 where day = (now() at time zone 'utc')::date - 1");
  assert.equal((await categoryGraph(db, 30)).nodes.find(node => node.slug === "moderation")!.confidence, 0.4);
});

test("an idea older than the job's 7 days is neither read nor counted as a backlog", async () => {
  const old = await idea("an idea from long ago", 60 * 24 * 8);
  assert.ok(old);
  const graph = await categoryGraph(db, 30);
  assert.equal(graph.uncategorized, 0);
  assert.deepEqual(await dueIdeas(db, 100), []);
});

test("the cap can stop a later batch of the same round, after earlier ones spent", async () => {
  for (let n = 0; n < 150; n++) await idea(`a moderation bot ${n}`);
  // $0.0002 a state: the first call (100 states) costs $0.02, and the cap fits it plus part of the next.
  camelRun.settings.decisionReply = body => [200, { model: "typesafe/jev-1.14", results: body.items.map(() => ({ answers: {
    category: { type: "choice", choice: "moderation", confidence: 0.9, probabilities: { moderation: 0.9 } },
    fits: { type: "noul", noul: 0.9 },
  }, usage: { inputTokens: 100, outputTokens: 0 }, costUsd: 0.0002 })), usage: { inputTokens: 100 * body.items.length, outputTokens: 0 }, costUsd: 0.0002 * body.items.length, ms: 100 }] as [number, unknown];
  const done = await categorizer({ monthlyUsd: 0.024, perRound: 150 }).run();
  assert.equal(done?.capped, true);
  assert.equal(done?.categorized, 100);
  assert.equal(camelRun.decisions.length, 1);
  // What it did spend is on the month, under the cap, and the rest is read next round.
  const spend = await categorySpend(db);
  assert.equal(spend.spent_usd, 0.02);
  assert.ok(spend.spent_usd <= 0.024);
  assert.equal((await categoryGraph(db, 30)).uncategorized, 50);
});

test("a new month starts at nothing, even with last month's dollars on record", async () => {
  await db.query(`insert into ops_state (key, value) values ('prompt_category_spend', '{"month":"2026-10","usd":4.9,"capUsd":5}')`);
  const february = () => Date.UTC(2026, 10, 2); // a month after October's month, in UTC
  await idea("a moderation bot");
  await categorizer({ monthlyUsd: 5, now: february }).run();
  const spend = await categorySpend(db, new Date(Date.UTC(2026, 10, 2)));
  assert.equal(spend.month, "2026-11");
  assert.equal(spend.spent_usd, 0.00003);
});

test("a node with counts cannot be deleted, only retired: its days stay, and it stops being an option", async () => {
  await idea("an anti-raid bot");
  camelRun.settings.decisionReply = body => [200, { model: "typesafe/jev-1.14", results: body.items.map(() => ({ answers: {
    category: { type: "choice", choice: "moderation_automod", confidence: 0.9, probabilities: { moderation_automod: 0.9 } },
    fits: { type: "noul", noul: 0.95 },
  }, usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001 })), usage: { inputTokens: 10, outputTokens: 0 }, costUsd: 0.00001, ms: 100 }] as [number, unknown];
  await categorizer().run();
  // A leaf with a day's counts is refused by the foreign key (before the parent's own restrict comes into it).
  await assert.rejects(db.query("delete from prompt_categories where slug = 'moderation_automod'"), /restrict|foreign key/i);
  // Retiring is the way: no longer an option, still there with its counts.
  await db.query("update prompt_categories set retired_at = now() where slug = 'moderation_automod'");
  const options = await categories(db);
  assert.equal(options.find(node => node.slug === "moderation_automod"), undefined);
  const graph = await categoryGraph(db, 30);
  const child = graph.nodes.find(node => node.slug === "moderation")!.children.find(node => node.slug === "moderation_automod")!;
  assert.equal(child.retired, true);
  assert.equal(child.prompts, 1);
  // And a retired node is not asked about: the next idea is put somewhere else.
  await idea("another anti-raid bot");
  await categorizer().run();
  const asked = Object.keys(camelRun.decisions.at(-1).items[0].questions.category.criteria);
  assert.equal(asked.includes("moderation_automod"), false);
});
