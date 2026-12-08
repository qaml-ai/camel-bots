import assert from "node:assert/strict";
import { test } from "node:test";
import { opsHandler } from "../src/ops/api.ts";
import { opsTools } from "../src/ops/mcp.ts";
import { announcements } from "../src/ops/queries.ts";
import { DASHBOARDS_ANNOUNCEMENT, VOICE_ANNOUNCEMENT } from "../src/shared/announcements.ts";
import { testDatabase } from "./storage-helpers.ts";
import { tokenOperator } from "./ops-operator-fixture.ts";

test("announcement readout counts people, excludes the team, and measures each showing's seven days", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  const names = ["made", "early", "late", "recent", "none", "team"];
  for (const name of names) {
    await db.query("insert into users (id, name) values ($1, $1)", [name]);
    await db.query(`insert into user_announcements (user_id, announcement, shown_at, closed)
      values ($1, $2, '2026-10-01T00:00:00Z', $3)`, [name, DASHBOARDS_ANNOUNCEMENT, name === "made" ? "tried" : name === "early" ? "dismissed" : null]);
  }
  await db.query("update user_announcements set shown_at = now() - interval '1 day' where user_id = 'recent'");
  const page = (bot: string, owner: string, offset: string) => db.query(`
    insert into app_bots (bot, owner, page_made_at)
    select $1, $2, shown_at + $3::interval from user_announcements where user_id = $2 and announcement = $4`, [bot, owner, offset, DASHBOARDS_ANNOUNCEMENT]);
  await page("made-one", "made", "0 seconds");
  await page("made-two", "made", "6 days 23 hours 59 minutes 59 seconds");
  await page("early-page", "early", "-1 second");
  await page("late-page", "late", "7 days");
  await page("recent-page", "recent", "1 hour");
  await page("team-page", "team", "2 days");
  await db.query("insert into user_announcements (user_id, announcement, closed) values ('none', $1, 'tried')", [VOICE_ANNOUNCEMENT]);
  const rows = await announcements(db, ["team"]);
  const dash = rows.find(row => row.announcement === DASHBOARDS_ANNOUNCEMENT)!;
  assert.deepEqual({ ...dash, first_shown: undefined, last_shown: undefined }, {
    announcement: DASHBOARDS_ANNOUNCEMENT, shown: 5, tried: 1, dismissed: 1, open: 3,
    first_shown: undefined, last_shown: undefined, made_page_7d: 2, made_page_7d_full: 1, made_page_7d_pct: 25, full_window: 4,
  });
  assert.equal(dash.first_shown.toISOString(), "2026-10-01T00:00:00.000Z");
  assert.ok(dash.last_shown > dash.first_shown);
  const voice = rows.find(row => row.announcement === VOICE_ANNOUNCEMENT)!;
  assert.equal(voice.shown, 1);
  assert.equal(voice.tried, 1);
  assert.equal(voice.open, 0);
  assert.equal(voice.made_page_7d, null);
  assert.equal(voice.made_page_7d_pct, null);
  assert.equal(voice.made_page_7d_full, null);
  assert.equal(voice.full_window, null);
  const included = (await announcements(db, ["team"], true)).find(row => row.announcement === DASHBOARDS_ANNOUNCEMENT)!;
  assert.equal(included.shown, 6);
  assert.equal(included.made_page_7d, 3);
  assert.equal(included.made_page_7d_full, 2);
  assert.equal(included.made_page_7d_pct, 40);
  assert.equal(included.full_window, 5);

  // The tool and the operator endpoint read the same rows. /api/ops/:tool uses the tool's schema too.
  const tool = opsTools(db, ["team"]).find(tool => tool.name === "announcements")!;
  assert.deepEqual(await tool.run(tool.input.parse({})), { rows });
  assert.deepEqual(await tool.run(tool.input.parse({ team: "true" })), { rows: await announcements(db, ["team"], true) });
  const handle = opsHandler({ db, token: "test-ops", operator: tokenOperator("test-ops"), team: ["team"] });
  const request = (query = "") => new Request(`https://bots.example/ops/announcements${query}`, { headers: { authorization: "Bearer test-ops" } });
  const response = (await handle(request()))!;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), JSON.parse(JSON.stringify({ rows })));
  assert.equal((await (await handle(request("?team=true")))!.json()).rows[0].shown, 6);
  await db.query("delete from app_bots where bot in ('made-one', 'made-two')");
  assert.equal((await announcements(db, ["team"]))[0].made_page_7d, 1, "deleted bots no longer count");
});

test("announcements with no rows have no readout", async () => {
  const { pool } = await testDatabase();
  assert.deepEqual(await announcements(pool(), []), []);
});

test("a partial week has no adoption percentage yet", async () => {
  const { pool } = await testDatabase();
  const db = pool();
  await db.query("insert into users (id, name) values ('recent', 'Recent')");
  await db.query("insert into user_announcements (user_id, announcement) values ('recent', $1)", [DASHBOARDS_ANNOUNCEMENT]);
  await db.query("insert into app_bots (bot, owner, page_made_at) values ('template', 'recent', now())");
  const [row] = await announcements(db, []);
  assert.equal(row.made_page_7d, 1);
  assert.equal(row.made_page_7d_full, 0);
  assert.equal(row.full_window, 0);
  assert.equal(row.made_page_7d_pct, null);
});
