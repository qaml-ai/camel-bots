import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { describe, test } from "node:test";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { PAGE_LIMITS } from "../src/shared/pages/tree.ts";
import { LIMITS } from "../templates/lib/announce/config.ts";
import { IDS, TemplateRig, textOf } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built";
const options = { skip, timeout: 120_000 };
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
let opened: TemplateRig | undefined;
test.after(async () => { opened?.close(); await pool.close(); });
type Args = Record<string, unknown>;
type List = { rows: Array<{ id: number; name: string }>; total: number };

function body(id: number) {
  const prefix = id % 3 === 0 ? "Search the body " : "Bulletin ";
  const unit = ['"\\\n', '🐫\n"', '\\"🐫'][id % 3];
  const room = 3000 - prefix.length;
  return prefix + unit.repeat(Math.floor((room - 1) / unit.length)) + "x".repeat((room - 1) % unit.length + 1);
}

async function seed() {
  const rig = await TemplateRig.start(["announce"], pool);
  opened = rig;
  const init = await rig.command("help");
  assert.equal(init.outcome.ok, true, init.outcome.error);
  const now = Date.now();
  assert.equal(LIMITS.posts, 100);
  const posts = Array.from({ length: LIMITS.posts }, (_, i) => {
    const id = i + 1, repeating = id <= 10 || (id <= 80 && id % 2 === 0);
    const state = id > 80 ? "sent" : id <= 10 ? "paused" : "scheduled";
    const sent = state === "sent" || repeating;
    return { id, state, repeating, sent, title: `Bulletin ${id} ${'"\\'.repeat(92)}`, body: body(id),
      last: sent ? now - id * 60_000 : null, next: state === "sent" ? null : now + id * 60_000,
      rule: repeating ? JSON.stringify({ kind: "daily", time: "09:00" }) : null };
  });
  // Keep each bound JSON parameter small, even for bodies made almost entirely of escapes.
  for (const p of posts) {
    rig.exec(`insert into announce_posts
      (guild_id,id,author_id,channel_id,home_channel_id,title,body,state,rule,zone,created_at,updated_at,next_at,reason,posts,last_at,last_channel_id,last_message_id)
      values (?,?,?,?,?,?,?,?,?,'UTC',?,?,?,?,?,?,?,?)`,
      IDS.guildA, p.id, IDS.ada, IDS.general, IDS.general, p.title, p.body, p.state, p.rule, now, now + p.id,
      p.next, p.state === "paused" ? "no_permission" : "", p.sent ? 2 : 0, p.last, p.sent ? IDS.general : null,
      p.sent ? String(700000000000000000n + BigInt(p.id)) : null);
  }
  return { rig, posts };
}
let seeded: ReturnType<typeof seed>;
const board = () => seeded ??= seed();
let slowest = { name: "", ms: 0 };
async function read<T>(rig: TemplateRig, short: string, args: Args = {}): Promise<T> {
  const start = performance.now();
  const run = await rig.page("data", `announce_${short}`, args);
  const ms = performance.now() - start;
  if (ms > slowest.ms) slowest = { name: short, ms };
  assert.equal(run.outcome.ok, true, run.outcome.error);
  assert.ok(JSON.stringify(run.outcome.result).length < PAGE_LIMITS.resultCharacters, short);
  return run.outcome.result as T;
}

describe("Announcements dashboard at the 100-post limit", () => {
  test.after(() => assert.ok(slowest.ms < 5_000, `slowest read: ${slowest.name} took ${Math.round(slowest.ms)} ms`));

  for (const view of ["coming", "sent"] as const) {
    test(`${view} pages, filters and searches 3,000-character posts with full totals within the result budget`, options, async () => {
      const { rig, posts } = await board();
      const inView = posts.filter(p => view === "coming" ? p.state !== "sent" : p.sent);
      for (const [show, q] of [["all", ""], ["repeating", ""], ["paused", ""], ["once", ""], ["all", "Search the body"], ["repeating", "Search the body"]]) {
        const matching = inView.filter(p => (show === "all" || (show === "repeating" && p.repeating) ||
          (show === "paused" && p.state === "paused") || (show === "once" && !p.repeating)) && (!q || p.body.includes(q)));
        const args = { view, ...(show === "all" ? {} : { show }), ...(q ? { q } : {}) };
        for (let page = 1; page <= Math.ceil(matching.length / 25) + 1; page++) {
          const result = await read<List>(rig, "posts", { ...args, ...(page === 1 ? {} : { page }) });
          assert.deepEqual(result.rows.map(r => r.id), matching.slice((page - 1) * 25, page * 25).map(p => p.id));
          assert.equal(result.total, matching.length);
          for (const row of result.rows) assert.ok(!Object.hasOwn(row, "body"));
        }
      }
      const oversized = await read<List>(rig, "posts", { view, limit: 200 });
      assert.deepEqual(oversized.rows.map(r => r.id), inView.slice(0, 25).map(p => p.id));
    });
  }

  test("overview returns ten attention rows, and the worst escaped detail and live preview keep the whole body", options, async () => {
    const { rig, posts } = await board();
    const overview = await read<{ attention: number; attention_rows: { id: number }[] }>(rig, "overview");
    assert.equal(overview.attention, 10);
    assert.deepEqual(overview.attention_rows.map(row => row.id), [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]);
    const biggest = posts.reduce((a, b) => JSON.stringify(a.body).length >= JSON.stringify(b.body).length ? a : b);
    assert.equal(biggest.body.length, 3000);
    const detail = await read<{ body: string }>(rig, "post", { post: biggest.id });
    assert.equal(detail.body, biggest.body);
    const preview = await read<{ card: unknown }>(rig, "preview", { text: biggest.body, when: "now", ping_list: false });
    assert.equal(textOf(preview.card), biggest.body);
  });
});
