// Voice's dashboard at scale: 5,000 people with saved notes (300 tuned out by staff, 300 by themselves, 150 of the
// second kind with older notes) and 200 call summaries of three 1,000-character sections made of `"` and `\` (two
// characters of JSON each), all written straight into the bot's database in a few statements. Every list pages and
// searches under camel's 64,000-character result limit, a limit of 1,000 is held to the list's largest page, each read
// is timed (the slowest is printed), no list shows a self tune-out by name, and no answer holds a note's words.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { IDS, TemplateRig, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const options = { skip, timeout: 600_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
after(() => pool.close());
const GUILD = IDS.guildA, PEOPLE = 5_000, SUMMARIES = 200, DAY = 24 * 60 * 60_000, MINUTE = 60_000;
const CALL_MS = 5_000;
const NOTE = "scaleNoteWordsNeverShown", SELF_NAME = "SelfTunedCanary";
const host = RecordingDiscordHost.prototype, permissions = host.memberPermissions;
// The harness has no channel inventory: everything the owner may see is viewable, as in a real server.
host.memberPermissions = function (this: RecordingDiscordHost, guild: string, user: string) { return permissions.call(this, guild, user, null); };

const slowest = new Map<string, number>();
async function read(rig: TemplateRig, name: string, args: Record<string, unknown> = {}) {
  const started = Date.now();
  const run: Run = await rig.page("data", `voice_${name}`, args);
  const took = Date.now() - started;
  slowest.set(name, Math.max(slowest.get(name) ?? 0, took));
  assert.equal(run.outcome.ok, true, `${name}: ${run.outcome.reason}: ${run.outcome.error}`);
  const text = JSON.stringify(run.outcome.result);
  assert.ok(text.length <= PAGE_LIMITS.resultCharacters, `${name} is ${text.length} characters`);
  assert.ok(!text.includes(NOTE) && !text.includes(SELF_NAME), `${name} revealed private words`);
  assert.ok(took < CALL_MS, `${name} took ${took} ms`);
  return run.outcome.result as Record<string, any>;
}
after(() => console.log(`voice scale, slowest read (ms): ${JSON.stringify(Object.fromEntries(slowest))}`));

for (const storage of ["bot", "server"] as const) test(`voice page at scale: ${storage} storage`, options, async () => {
  const { files, modules } = await assembleTemplate(["voice"]);
  const rig = await TemplateRig.start({ ...files, "bot.ts": botTs(modules, true, storage) }, pool);
  try {
    assert.equal((await rig.command("help")).outcome.ok, true);
    const now = Date.now();
    const quotes = (n: number) => '"\\'.repeat(n / 2);
    // Everyone has a 32-character name of quotes, 3 notes; 0 to 299 tuned out by staff, 300 to 599 by themselves.
    rig.exec(`with recursive n(i) as (select 0 union all select i + 1 from n where i < ${PEOPLE - 1})
      insert into voice_people (guild_id, user_id, name, spoke_at, ignored, ignored_at)
      select ?, '5' || printf('%017d', i), case when i between 300 and 599 then ? || i else printf('%04d', i) || ? end,
        ? - (i % 5) * 60000, case when i < 300 then 2 when i < 600 then 1 else 0 end, case when i < 600 then ? else 0 end from n`,
      GUILD, SELF_NAME, quotes(28), now, now - 1000);
    rig.exec(`with recursive n(i) as (select 0 union all select i + 1 from n where i < ${PEOPLE * 3 - 1})
      insert into voice_notes (guild_id, user_id, id, text, at) select ?, '5' || printf('%017d', i / 3), i % 3, ? || i, ? - i from n`,
      GUILD, NOTE, now);
    rig.exec(`with recursive n(i) as (select 0 union all select i + 1 from n where i < ${SUMMARIES - 1})
      insert into voice_summaries (guild_id, started, channel_id, ended_at, people, minutes, sections, posted)
      select ?, ? - i * 600000, ?, ? - i * 600000 + 300000, 5, 5, ?, 1 from n`,
      GUILD, now - 3 * DAY, IDS.lounge, now - 3 * DAY, JSON.stringify([quotes(1000), quotes(1000), quotes(1000)]));
    rig.exec("insert or replace into core_settings (guild, module, value) values (?, 'voice', ?)", GUILD, JSON.stringify({ notes: true, notesChannel: IDS.general }));

    const overview = await read(rig, "overview");
    assert.deepEqual([overview.remembered, overview.tuned_out], [PEOPLE, 600]);

    // Memory: everyone with notes but the 300 who tuned themselves out.
    const SHOWN = PEOPLE - 300;
    const first = await read(rig, "people", { view: "memory", limit: 1_000 });
    assert.deepEqual([first.total, first.rows.length], [SHOWN, 25]);
    const ids = new Set<string>();
    for (const page of [1, 2, 40, 188, 189]) {
      const answer = await read(rig, "people", { view: "memory", limit: 25, page });
      for (const row of answer.rows) { assert.ok(!ids.has(row.id)); ids.add(row.id); }
      assert.equal(answer.rows.length, page < 188 ? 25 : page === 188 ? SHOWN - 25 * 187 : 0);
    }
    const found = await read(rig, "people", { view: "memory", q: "0042" });
    assert.deepEqual(found.rows.map((row: Record<string, string>) => row.user_id), [`5${String(42).padStart(17, "0")}`]);
    assert.equal((await read(rig, "people", { view: "memory", q: SELF_NAME })).total, 0);

    // Tuned out by staff: 300, never the 300 who did it themselves.
    const tuned = await read(rig, "people", { view: "tuned", limit: 1_000 });
    assert.deepEqual([tuned.total, tuned.rows.length], [300, 25]);
    assert.equal((await read(rig, "people", { view: "tuned", limit: 25, page: 12 })).rows.length, 25);
    assert.equal((await read(rig, "people", { view: "tuned", limit: 25, page: 13 })).rows.length, 0);

    // Summaries: 200 of them, each section capped, a page of ten under the limit.
    const calls = await read(rig, "calls", { limit: 1_000 });
    assert.deepEqual([calls.total, calls.rows.length], [SUMMARIES, 10]);
    const last = await read(rig, "calls", { page: 20 });
    assert.deepEqual([last.total, last.rows.length], [SUMMARIES, 10]);
    assert.equal((await read(rig, "calls", { page: 21 })).rows.length, 0);
  } finally {
    rig.close();
  }
});
