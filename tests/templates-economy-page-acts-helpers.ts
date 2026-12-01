// Shared helpers for templates-economy-page-acts tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { components, IDS, lastMessage, type PagePerson, type Person, type Run, type TemplateRig } from "./template-harness.ts";
import { A, answer, economyRig, ok, patchHost, pool, seed, skip, type Args } from "./templates-economy-page-seed.ts";

export const options = { skip, timeout: 300_000 };
export const opened: TemplateRig[] = [], refusals: string[] = [];

/** Register shared Discord host, assertion, and runtime pool lifecycle hooks. */
export function registerEconomyActsLifecycle(): void {
  const restore = patchHost();
  test.afterEach(() => {
    try {
      for (const rig of opened) for (const run of rig.runs) {
        for (const call of run.calls) {
          assert.ok(!["dm", "kick", "ban"].includes(call.method), call.method);
          if (call.method === "send") assert.ok([IDS.general, IDS.levels, IDS.spam].some(id => id === call.args[0]), "send goes to a guild text channel");
        }
        for (const action of run.actions) {
          if (action.type === "discord") assert.doesNotMatch(action.note, /\bDM(?:ed)?\b/i);
          if (action.type === "send") assert.ok([IDS.general, IDS.levels, IDS.spam].some(id => id === action.channel));
        }
      }
    } finally { for (const rig of opened.splice(0)) rig.close(); }
  });
  test.after(() => {
    try {
      for (const words of refusals) {
        assert.ok(words.length <= 200, words);
        assert.match(words, /\.$/);
        assert.doesNotMatch(words, /<[@#:]|<t:|\d{15,}|\*\*/);
      }
    } finally { restore(); pool.close(); }
  });
}

export async function start() {
  const rig = await economyRig();
  opened.push(rig);
  return { rig, ...await seed(rig) };
}
export async function method(rig: TemplateRig, short: string, args: Args, who: PagePerson = "owner") {
  const run = await rig.pageAs(who, "method", `economy_${short}`, args);
  answer(rig, "methods", short, run);
  return run;
}
export const done = (run: Run) => (run.outcome.result as { done: string }).done;
const tables = ["members", "days", "log", "items", "roles", "inventory", "requests", "jobs", "pay", "pending", "counters"];
export function state(rig: TemplateRig) {
  return Object.fromEntries([
    ...tables.map(t => [t, rig.query(`select * from economy_${t} where guild_id=? order by rowid`, A)] as const),
    ...["settings", "timers", "problems", "queue"].map(t => [`core_${t}`, rig.query(`select * from core_${t} where guild=? order by rowid`, A)] as const),
  ]);
}
export const balance = (rig: TemplateRig, user: string) => Number(rig.query("select balance from economy_members where guild_id=? and user_id=?", A, user)[0]?.balance ?? 0);

/** Card confirms have ids of their own, and the two clocks run independently. Keep every amount, duration and grant. */
export function twinState(rig: TemplateRig) {
  const rows = state(rig);
  rows.counters = rows.counters.filter(r => r.name !== "pending");
  const normalize = (_key: string, value: unknown): unknown => {
    if (typeof value === "number" && value > 1e12) return "<time>";
    if (typeof value === "string" && value.startsWith("{")) return JSON.parse(value);
    if (typeof value === "string") return value.replace(/<t:\d+:/g, "<t:time:");
    return value;
  };
  return JSON.parse(JSON.stringify({ ...rows, pending: rows.pending.map(({ id, ...rest }) => rest), rolesInDiscord: [...rig.roles].map(([id, held]) => [id, [...held].sort()]) }, normalize));
}
export function button(run: Run, prefix: string) {
  const id = components(lastMessage(run)).map(c => String(c.customId)).find(s => s.startsWith(prefix));
  assert.ok(id, prefix);
  return id;
}
export async function cardItem(rig: TemplateRig, what: "buy" | "use", item: number, user: Person) {
  const card = ok(await rig.command(what === "buy" ? "coins shop" : "coins items", {}, { user }));
  const messageId = rig.lastMessageId(card);
  const press = ok(await rig.click(`economy:${what}:${item}`, { user, messageId }));
  return ok(await rig.click(button(press, "economy:ok:"), { user, messageId }));
}
export function effects(run: Run) {
  // Edits of the private shop or staff card are the card's reply. A request post is a public Discord effect on both.
  const posts = run.calls.filter(c => ["send", "addRole", "removeRole"].includes(c.method) || c.method === "edit" && c.args[0] === IDS.spam);
  return JSON.parse(JSON.stringify(posts).replace(/<t:\d+:/g, "<t:time:"));
}
export const roleReads = (run: Run) => run.calls.filter(c => !["send", "addRole", "removeRole"].includes(c.method)).map(c => c.method);
export function requestPost(rig: TemplateRig, request: number) {
  const row = rig.query<{ message_id: string }>("select message_id from economy_requests where guild_id=? and id=?", A, request)[0];
  assert.ok(row?.message_id);
  return row.message_id;
}
export const REAL_MONEY = "This shop is for things in this server, like roles and perks. Coins can't buy things that cost real money, such as Nitro, gift cards, Robux or crypto. To give those away, use a giveaway.";
export async function refuses(rig: TemplateRig, short: string, args: Args, words: string, who: PagePerson = "owner") {
  const before = state(rig);
  const run = await rig.pageAs(who, "method", `economy_${short}`, args);
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words], JSON.stringify(args));
  refusals.push(run.outcome.error!);
  assert.deepEqual(state(rig), before, words);
  return run;
}
export const stored = (rig: TemplateRig) => JSON.parse(String(rig.query("select value from core_settings where guild=? and module='economy'", A)[0]!.value));
