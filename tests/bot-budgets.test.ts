// Bots' daily AI budgets (src/app/budgets.ts): the default, an owner's own up to the cap (clamped, every change kept),
// the owner's ceiling across their bots, the refusal kept for the bot's page and the watcher, and a raise that lets
// ctx.ai go on the same day. camelRun's runs are faked at its HTTP API.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { CamelRunAi } from "../src/app/ai.ts";
import { BotBudgets, nextMidnightUtc } from "../src/app/budgets.ts";
import { detect } from "../src/ops/watcher.ts";
import { testDatabase } from "./storage-helpers.ts";

async function setup() {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('ana', 'Ana'), ('bo', 'Bo')");
  await db.query("insert into app_bots (bot, owner) values ('b1', 'ana'), ('b2', 'ana'), ('b3', 'bo')");
  await db.query("insert into discord_bots (bot, name) values ('b1', 'mochi'), ('b2', 'quizzy'), ('b3', 'penny')");
  return db;
}

test("budgets: the default, an owner's own up to the cap (clamped), and every change kept", async () => {
  const db = await setup();
  const budgets = new BotBudgets(db, { defaultUsd: 1, maxUsd: 5, ownerMaxUsd: 20 });
  const fresh = await budgets.get("b1");
  assert.deepEqual(
    [fresh.limitUsd, fresh.isDefault, fresh.usedUsd, fresh.leftUsd, fresh.owner, fresh.ownerUsedUsd, fresh.limitedAt, fresh.stop],
    [1, true, 0, 1, "ana", 0, null, "This bot has used today's AI budget ($1); it resets at midnight UTC"]);
  assert.equal(fresh.resetsAt.toISOString(), nextMidnightUtc().toISOString());
  assert.ok(fresh.resetsAt.getTime() > Date.now() && fresh.resetsAt.getTime() - Date.now() <= 86_400_000);

  const raised = await budgets.set("b1", "ana", 2.499, "web");
  assert.deepEqual([raised.budget.limitUsd, raised.budget.isDefault, raised.previousUsd, raised.clamped], [2.5, false, 1, false]);
  const capped = await budgets.set("b1", "ana", 50, "builder");
  assert.deepEqual([capped.budget.limitUsd, capped.previousUsd, capped.clamped], [5, 2.5, true]);
  await assert.rejects(budgets.set("b1", "ana", -1, "web"), RangeError);
  await assert.rejects(budgets.set("nope", "ana", 1, "web"), /No bot nope/);
  const changes = (await db.query("select bot, owner, actor, via, previous_usd, daily_usd from bot_ai_budget_changes order by id")).rows
    .map(row => [row.bot, row.owner, row.actor, row.via, Number(row.previous_usd), Number(row.daily_usd)]);
  assert.deepEqual(changes, [["b1", "ana", "ana", "web", 1, 2.5], ["b1", "ana", "ana", "builder", 2.5, 5]]);
  // The cap is never below the default.
  assert.equal(new BotBudgets(db, { defaultUsd: 3, maxUsd: 2 }).limits.maxUsd, 3);
});

test("budgets: an owner's bots together stop at the ceiling, and say it is the owner's", async () => {
  const db = await setup();
  const budgets = new BotBudgets(db, { defaultUsd: 1, maxUsd: 5, ownerMaxUsd: 1.5 });
  await budgets.set("b1", "ana", 5, "web");
  await db.query("insert into bot_ai_spend (bot, day, usd) values ('b1', (now() at time zone 'utc')::date, 1), ('b2', (now() at time zone 'utc')::date, 0.25), ('b3', (now() at time zone 'utc')::date, 0.9)");
  // Yesterday's never counts.
  await db.query("insert into bot_ai_spend (bot, day, usd) values ('b1', (now() at time zone 'utc')::date - 1, 9)");
  const b1 = await budgets.get("b1");
  assert.deepEqual([b1.usedUsd, b1.ownerUsedUsd, b1.leftUsd, b1.ownerLimited], [1, 1.25, 0.25, true]);
  assert.equal(b1.stop, "This bot's owner has used today's AI budget for all their bots ($1.5); it resets at midnight UTC");
  // Bo's bots are his own.
  const b3 = await budgets.get("b3");
  assert.deepEqual([b3.ownerUsedUsd, b3.leftUsd, b3.ownerLimited], [0.9, 0.1, false]);
  // A bot no one owns has no ceiling.
  const stray = await budgets.get("stray");
  assert.deepEqual([stray.owner, stray.leftUsd, stray.ownerLimited], [null, 1, false]);
});

test("ctx.ai: refused at the budget (kept, and found by the watcher), then let go on the same day once it is raised", async () => {
  const db = await setup();
  const runs: any[] = [];
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    runs.push(JSON.parse(text));
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ id: `run_${runs.length}`, status: "completed", text: "ok", output: null, error: null, usage: { costUsd: 0.6 }, toolCalls: [], toolErrors: [], sourceErrors: [], files: [], expiresAt: null }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  try {
    const budgets = new BotBudgets(db, { defaultUsd: 1, maxUsd: 5, ownerMaxUsd: 20 });
    const ai = new CamelRunAi({ db, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, apiKey: "k", dailyUsd: 1, budgets });
    await ai.run("b1", { prompt: "one" });
    await ai.run("b1", { prompt: "two" });
    assert.equal(runs[1].spendLimit.usd, 0.4);
    assert.equal((await budgets.get("b1")).limitedAt, null);
    await assert.rejects(ai.run("b1", { prompt: "three" }), /This bot has used today's AI budget \(\$1\)/);
    assert.equal(runs.length, 2);
    const hit = await budgets.get("b1");
    assert.ok(hit.limitedAt && hit.leftUsd <= 0);
    // Refused again: the first refusal's time is kept.
    await assert.rejects(ai.run("b1", { prompt: "four" }), /used today's AI budget/);
    assert.equal((await budgets.get("b1")).limitedAt!.getTime(), hit.limitedAt!.getTime());
    // The watcher's finding: once per bot per day.
    const found = (await detect(db)).filter(finding => finding.check === "bot_budget");
    assert.deepEqual(found.map(finding => [finding.key, finding.severity, finding.once, finding.summary]), [
      [`bot_budget:b1:${new Date().toISOString().slice(0, 10)}`, "warn", true, "@mochi (Ana's) hit its daily AI budget ($1)"],
    ]);

    // Raised: the same day, the next call runs with what the new budget leaves.
    await budgets.set("b1", "ana", 3, "web");
    await ai.run("b1", { prompt: "five" });
    assert.equal(Math.round(runs.at(-1).spendLimit.usd * 1e6) / 1e6, 1.8);
  } finally { server.closeAllConnections(); server.close(); }
});
