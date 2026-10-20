/**
 * Where a sign-up came from (src/ops/queries.ts SIGNUP_SOURCE_SQL): the link's ref, else the MCP client (ChatGPT, Codex,
 * any other) whose first /mcp connection came within an hour of the account, else direct; and every tool that says it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mcpSignupRef } from "../src/api/oauth.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { SIGNUP_SOURCE_SQL } from "../src/ops/queries.ts";
import { testDatabase } from "./storage-helpers.ts";

const { pool } = await testDatabase();
const db = pool();

const TEAM = "100000000000000000";
// Each account made `ago` hours back; a grant `grantAfter` hours after it (null: none). Each signed in on the website
// (its Discord @handle recorded), but for `dm`: made by DMing camelBot, with no handle until a first web sign-in.
const PEOPLE: Array<{ id: string; ref: string | null; ago: number; grants: Array<{ client: string; after: number; resource?: string }>; expected: string; dm?: boolean }> = [
  { id: "200000000000000001", ref: null, ago: 30, grants: [{ client: "ChatGPT", after: 0.01 }], expected: "chatgpt" },
  // Connected ChatGPT a day after making the account: they came some other way.
  { id: "200000000000000002", ref: null, ago: 48, grants: [{ client: "ChatGPT", after: 24 }], expected: "direct" },
  { id: "200000000000000003", ref: "reddit", ago: 50, grants: [{ client: "ChatGPT", after: 30 }], expected: "reddit" },
  // A link's ref wins even when ChatGPT connected at once.
  { id: "200000000000000004", ref: "discord-page", ago: 20, grants: [{ client: "chatgpt", after: 0.1 }], expected: "discord-page" },
  { id: "200000000000000005", ref: null, ago: 10, grants: [{ client: "Codex", after: 0.5 }], expected: "codex" },
  { id: "200000000000000006", ref: null, ago: 12, grants: [{ client: "Claude", after: 0.2 }], expected: "mcp" },
  // The earliest grant decides: Codex first, ChatGPT later.
  { id: "200000000000000007", ref: null, ago: 40, grants: [{ client: "ChatGPT", after: 3 }, { client: "codex", after: 0.3 }], expected: "codex" },
  // An ops grant (the team's /ops/mcp) isn't a sign-up source.
  { id: "200000000000000008", ref: null, ago: 5, grants: [{ client: "Claude", after: 0.1, resource: "ops" }], expected: "direct" },
  // Set going forward by the sign-in page (signup_ref chatgpt) with no grant left.
  { id: "200000000000000009", ref: "chatgpt", ago: 2, grants: [], expected: "chatgpt" },
  { id: "200000000000000010", ref: "", ago: 3, grants: [], expected: "direct" },
  // Made by DMing camelBot; and by /camel create, whose ref says so.
  { id: "200000000000000011", ref: null, ago: 4, grants: [], expected: "discord-dm", dm: true },
  { id: "200000000000000012", ref: "camel-create", ago: 4, grants: [], expected: "camel-create", dm: true },
  // Made by a DM since this release (its ref says so), then signed in on the website (a handle): still from DMs.
  { id: "200000000000000014", ref: "discord-dm", ago: 2, grants: [], expected: "discord-dm" },
];

for (const person of PEOPLE) {
  await db.query("insert into users (id, name, signup_ref, username, created_at) values ($1, $1, $2, $3, now() - make_interval(secs => $4))",
    [person.id, person.ref, person.dm ? null : `user${person.id.slice(-2)}`, person.ago * 3600]);
  for (const [index, grant] of person.grants.entries()) {
    await db.query(`insert into mcp_grants (id, owner, client_id, client_name, resource, created_at)
      values ($1, $2, 'client', $3, $4, now() - make_interval(secs => $5))`, [`grt_${person.id}_${index}`, person.id, grant.client, grant.resource ?? "bots", (person.ago - grant.after) * 3600]);
  }
}
await db.query("insert into users (id, name, created_at) values ($1, 'Team', now() - interval '1 hour')", [TEAM]);
await db.query("insert into mcp_grants (id, owner, client_id, client_name, created_at) values ('grt_team', $1, 'client', 'ChatGPT', now() - interval '50 minutes')", [TEAM]);

test("an account's source: its ref; else ChatGPT, Codex or another MCP client connected within an hour; else direct", async () => {
  const { rows } = await db.query(`select u.id, ${SIGNUP_SOURCE_SQL("u")} as source from users u where u.id <> $1`, [TEAM]);
  const got = Object.fromEntries(rows.map(row => [row.id, row.source]));
  for (const person of PEOPLE) assert.equal(got[person.id], person.expected, person.id);
});

test("an MCP client's name as the sign-in page's ref", () => {
  assert.deepEqual(["ChatGPT", "chatgpt connector", "Codex", "OpenAI Codex CLI", "Claude", "An MCP client"].map(mcpSignupRef), ["chatgpt", "chatgpt", "codex", "codex", "mcp", "mcp"]);
});

test("signups_daily, users and cohorts say the derived source; the team's accounts stay out", async () => {
  const tools = Object.fromEntries(opsTools(db, [TEAM]).map(tool => [tool.name, tool]));
  const daily = (await tools.signups_daily!.run({ days: 30 })).rows as Array<{ source: string; count: number }>;
  const bySource: Record<string, number> = {};
  for (const row of daily) bySource[row.source] = (bySource[row.source] ?? 0) + row.count;
  const expected: Record<string, number> = {};
  for (const person of PEOPLE) expected[person.expected] = (expected[person.expected] ?? 0) + 1;
  assert.deepEqual(bySource, expected);

  const users = (await tools.users!.run({})).rows as Array<{ id: string; ref: string | null; source: string; team: boolean }>;
  for (const person of PEOPLE) {
    const user = users.find(row => row.id === person.id)!;
    assert.equal(user.source, person.expected, person.id);
    assert.equal(user.ref, person.ref, "ref is the link's, as signup_ref holds it");
  }
  assert.equal(users.find(row => row.id === TEAM)!.source, "chatgpt");

  const cohorts = (await tools.cohorts!.run({ weeks: 2 })).rows as Array<{ week: number; size: number; sources: Record<string, number> }>;
  const sizes: Record<string, number> = {};
  for (const row of cohorts.filter(row => row.week === 0)) for (const [source, n] of Object.entries(row.sources)) sizes[source] = (sizes[source] ?? 0) + n;
  assert.deepEqual(sizes, expected);
  assert.equal(cohorts.filter(row => row.week === 0).reduce((sum, row) => sum + row.size, 0), PEOPLE.length);
  const chatgpt = (await tools.cohorts!.run({ weeks: 2, source: "chatgpt" })).rows as Array<{ week: number; size: number; sources: Record<string, number> }>;
  assert.equal(chatgpt.filter(row => row.week === 0).reduce((sum, row) => sum + row.size, 0), expected.chatgpt);
  for (const row of chatgpt) assert.deepEqual(Object.keys(row.sources), ["chatgpt"]);
});

test("no Discord handle means a DM's account only since handles were recorded (migrations/072, 2026-10-13)", async () => {
  await db.query(`insert into users (id, name, created_at) values ('200000000000000020', 'Before', '2026-10-13T12:00:00Z'),
    ('200000000000000021', 'After', '2026-10-13T22:30:00Z')`);
  const { rows } = await db.query(`select u.id, ${SIGNUP_SOURCE_SQL("u")} as source from users u where u.id in ('200000000000000020', '200000000000000021') order by u.id`);
  assert.deepEqual(rows.map(row => row.source), ["direct", "discord-dm"]);
  await db.query("delete from users where id in ('200000000000000020', '200000000000000021')");
});

test("front_door_daily's direct sign-ups leave out accounts made in camelBot's DMs (discord-dm)", async () => {
  await db.query("insert into front_door_days (day, event, source, count) values ((now() at time zone 'utc')::date, 'view', 'direct', 1) on conflict do nothing");
  const today = new Date().toISOString().slice(0, 10);
  const madeToday = (person: (typeof PEOPLE)[number]) => new Date(Date.now() - person.ago * 3600_000).toISOString().slice(0, 10) === today;
  const tools = Object.fromEntries(opsTools(db, [TEAM]).map(tool => [tool.name, tool]));
  const front = (await tools.front_door_daily!.run({ days: 1 })) as { rows: Array<{ day: string; direct_signups: number }> };
  assert.equal(front.rows.find(row => row.day === today)?.direct_signups ?? 0, PEOPLE.filter(person => person.expected === "direct" && madeToday(person)).length);
});
