// lib/giveaways (docs/templates/giveaways.md): its acceptance scenarios (section 13), run through the real runtime with
// tests/template-harness.ts, and the draw (draw.ts) on its own. Where the rig has no hook (a member who left, a short
// time left, a bug in a step), a test changes one function of the bot's own copy of the module, as camel-builder would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { checkBot, components, IDS, lastMessage, TemplateRig, textOf, type Run } from "./template-harness.ts";
import { drawPeople, generator, pickFrom } from "../templates/lib/giveaways/draw.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

const DAY = 86_400_000;
const bo = { id: IDS.bo, name: "Bo" };
const cy = { id: IDS.cy, name: "Cy" };
const person = (n: number) => ({ id: `3000000000000001${String(n).padStart(2, "0")}`, name: `P${n}` });

const ok = (run: Run) => assert.equal(run.outcome.ok, true, run.outcome.error);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply");
const sends = (run: Run) => run.actions.filter(action => action.type === "send");
const edits = (run: Run) => run.actions.filter(action => action.type === "edit");
const said = (run: Run) => textOf(run.actions.filter(action => action.type === "reply" || action.type === "edit").map(action => ("message" in action ? action.message : null)));
const sentText = (run: Run) => textOf(sends(run).map(action => action.message));

type Row = Record<string, unknown>;
const giveaway = (rig: TemplateRig, n = 1, guild: string = IDS.guildA) => rig.query<Row>("select * from giveaways_giveaways where guild_id = ? and number = ?", guild, n)[0]!;
const timers = (rig: TemplateRig) => rig.query<{ guild: string; kind: string; key: string; due: number }>("select guild, kind, key, due from core_timers where module = 'giveaways' order by guild, kind, key");
const winners = (rig: TemplateRig, n = 1) => rig.query<{ user_id: string; status: string; round: number; reason: string }>("select user_id, status, round, reason from giveaways_winners where guild_id = ? and number = ? order by round, drawn_at, user_id", IDS.guildA, n);
const setGiveaways = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'giveaways', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
const setGeneral = (rig: TemplateRig, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(values));

/** The bot's files with giveaways (and `also`), each `[file, from, to]` change made to its copy of the module. */
async function files(also: string[] = [], changes: Array<[string, string, string]> = []): Promise<Record<string, string>> {
  const { files: made } = await assembleTemplate(["giveaways", ...also]);
  for (const [file, from, to] of changes) {
    const path = `lib/giveaways/${file}`;
    assert.ok(made[path]!.includes(from), `${path} has ${from}`);
    made[path] = made[path]!.replace(from, to);
  }
  return made;
}

/** `start`, by Ada unless said: its run and the post's id. */
async function start(rig: TemplateRig, options: Record<string, string | number> = {}, at: Parameters<TemplateRig["command"]>[2] = {}): Promise<{ run: Run; post: string }> {
  const run = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options }, at);
  ok(run);
  const post = sends(run)[0];
  return { run, post: post && "id" in post ? post.id : "" };
}

/** Fire core's timer alarm until `done` holds (or 20 times): what each run did. */
async function fireUntil(rig: TemplateRig, done: () => boolean): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < 20 && !done(); i++) {
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
const ended = (rig: TemplateRig, n = 1) => () => giveaway(rig, n).status !== "running" && giveaway(rig, n).step === "";

test("start posts one giveaway with one timer, at its end as a date; Join, Join again, Leave; a rush is batched; the end draws and announces", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 1. One send, a layout; one timer, the end, due at ends_at; the alarm with it.
    const { run, post } = await start(rig, { winners: 2 });
    assert.equal(sends(run).length, 1);
    const shown = textOf(sends(run)[0]!.message);
    for (const part of ["Nitro", "**2** winners", "Ends <t:", "No one has entered yet."]) assert.ok(shown.includes(part), part);
    assert.ok(components(sends(run)[0]!.message).some(button => button.customId === "giveaways:join:1"));
    assert.match(said(run), /Posted giveaway #1 in <#200000000000000001>/);
    assert.match(said(run), /To ping a role when a giveaway starts/);
    const g = giveaway(rig);
    assert.equal(g.status, "running");
    assert.ok(Math.abs(Number(g.ends_at) - (Date.now() + 3 * DAY)) < 5_000);
    assert.deepEqual(timers(rig), [{ guild: IDS.guildA, kind: "end", key: "1", due: g.ends_at }]);
    assert.ok(Math.abs(rig.alarms.get("core:timer")! - Number(g.ends_at)) < 5_000);

    // 5. Join: a private reply with Leave, one entry, the post edited at once, no timer, no member read.
    const join = await rig.click("giveaways:join:1", { messageId: post, user: bo });
    ok(join);
    assert.equal(replies(join).length, 1);
    assert.match(said(join), /You're in! Good luck\./);
    assert.ok(components(replies(join)[0]!.message).some(button => button.customId === "giveaways:leave:1"));
    assert.deepEqual(rig.query("select user_id, tickets from giveaways_entries"), [{ user_id: IDS.bo, tickets: 1 }]);
    assert.equal(giveaway(rig).entries, 1);
    assert.equal(edits(join).length, 1);
    assert.match(textOf(edits(join)[0]!.message), /\*\*1\*\* entered\./);
    assert.deepEqual(timers(rig).map(t => t.kind), ["end"]);
    assert.ok(!join.calls.some(call => call.method === "fetchMember"));
    // Core's two, the giveaway with Bo's entry, the insert, the counters, the post's shown count.
    assert.equal(join.sql.filter(sql => /giveaways_/.test(sql)).length, 4);

    // 6. Join again: nothing written, no edit.
    const again = await rig.click("giveaways:join:1", { messageId: post, user: bo });
    assert.match(said(again), /You're already in\. Good luck!/);
    assert.equal(giveaway(rig).entries, 1);
    assert.equal(edits(again).length, 0);

    // 7. Leave, on that private reply: it changes in place, with Join again.
    const reply = rig.lastMessageId(join);
    const leave = await rig.click("giveaways:leave:1", { messageId: reply, user: bo });
    ok(leave);
    const changed = edits(leave).find(edit => edit.type === "edit" && edit.messageId === reply)!;
    assert.match(textOf(changed.message), /You left the giveaway for \*\*Nitro\*\*\./);
    assert.ok(components(changed.message).some(button => button.customId === "giveaways:join:1"));
    assert.equal(giveaway(rig).entries, 0);
    assert.deepEqual(rig.query("select * from giveaways_entries"), []);

    // Leave inside 10 s of the last edit: a refresh timer, not an edit.
    assert.equal(edits(leave).length, 1);
    assert.deepEqual(timers(rig).map(t => t.kind), ["end", "refresh"]);

    // 8. A rush (10 s on): Bo's Join edits at once; Cy's, inside 10 s, sets one refresh timer; ten more leave it so.
    rig.exec("update giveaways_giveaways set shown_at = shown_at - 10000");
    rig.exec("delete from core_timers where kind = 'refresh'");
    const bo2 = await rig.click("giveaways:join:1", { messageId: reply, user: bo });
    assert.equal(edits(bo2).filter(edit => edit.type === "edit" && edit.messageId === post).length, 1);
    const cyJoin = await rig.click("giveaways:join:1", { messageId: post, user: cy });
    assert.equal(edits(cyJoin).length, 0);
    const shownAt = Number(giveaway(rig).shown_at);
    const refresh = () => timers(rig).find(t => t.kind === "refresh");
    assert.equal(refresh()?.due, shownAt + 10_000);
    for (let n = 1; n <= 10; n++) {
      const more = await rig.click("giveaways:join:1", { messageId: post, user: person(n) });
      ok(more);
      assert.equal(edits(more).length, 0);
    }
    assert.equal(refresh()?.due, shownAt + 10_000);
    // (The alarm was set for the refresh deleted above: its first run finds nothing due and sets it for this one.)
    const fired = (await fireUntil(rig, () => !refresh())).flatMap(edits);
    assert.equal(fired.length, 1);
    assert.match(textOf(fired[0]!.message), /\*\*12\*\* entered\./);

    // 15. The end: 2 winners of 12, the post edited to them with Results, one announcement, no end or refresh timer left.
    const end = (await rig.alarm())!;
    ok(end);
    const won = winners(rig).filter(w => w.status === "won");
    assert.equal(won.length, 2);
    assert.ok(won.every(w => w.round === 1));
    const endedPost = edits(end).find(edit => edit.type === "edit" && edit.messageId === post)!;
    assert.match(textOf(endedPost.message), /🏆 Won by <@\d+> and <@\d+>\./);
    assert.deepEqual(components(endedPost.message).map(button => button.customId), ["giveaways:results:1"]);
    assert.equal(sends(end).length, 1);
    const announced = sentText(end);
    for (const w of won) assert.ok(announced.includes(`<@${w.user_id}>`));
    assert.match(announced, /You won \*\*Nitro\*\*/);
    assert.match(announced, /Ada will be in touch about your prize\./);
    const after = giveaway(rig);
    assert.deepEqual([after.status, after.round, after.step], ["ended", 1, ""]);
    assert.deepEqual(timers(rig).map(t => t.kind), ["purge"]);
    assert.ok(Math.abs(timers(rig)[0]!.due - (Number(after.ends_at) + 30 * DAY)) < 1_000);
    const late = await rig.click("giveaways:join:1", { messageId: post, user: person(20) });
    assert.match(said(late), /^This giveaway has ended\.$/m);

    // 9. A refresh that fires after the end does nothing: the post keeps its winners, no Join comes back.
    rig.exec("insert into core_timers (module, guild, kind, key, due, data, tries) values ('giveaways', ?, 'refresh', '1', ?, null, 0)", IDS.guildA, Date.now() - 1);
    rig.exec("delete from core_timers where kind = 'purge'");
    const stale = (await rig.schedule("core:timer"))!;
    ok(stale);
    assert.equal(edits(stale).length, 0);
  } finally { rig.close(); }
});

test("times, options and limits: bad times, a date in the server's zone, staff only, 25 at once, a channel that refuses", { skip, timeout: 120_000 }, async () => {
  const rig = await TemplateRig.start(["giveaways"], pool);
  try {
    // 2. Each refused with nothing sent, no row and no timer.
    const refusals: Array<[Record<string, string | number>, RegExp]> = [
      [{ duration: "3" }, /^Add a unit to the time, like 30m, 2h or 3d\.$/],
      [{ duration: "banana" }, /^I can't read "banana" as a time\. Try 30m, 2h, 3d, or a date and time like 2026-12-01 18:00\.$/],
      [{ duration: "30s" }, /^A giveaway runs 1 minute at least\.$/],
      [{ duration: "90d" }, /^A giveaway runs 60 days at most\.$/],
      [{ duration: "2020-01-01 10:00" }, /^That time has passed\.$/],
      [{ winners: 0 }, /^Winners must be a whole number from 1 to 20\.$/],
      [{ winners: 21 }, /^Winners must be a whole number from 1 to 20\.$/],
      [{ prize: "x".repeat(201) }, /^Keep the prize under 200 characters\.$/],
      [{ role: IDS.guildA }, /^Everyone has @everyone\. To let everyone enter, leave out the role\.$/],
    ];
    for (const [options, refusal] of refusals) {
      const run = await rig.command("giveaway start", { prize: "Nitro", duration: "3d", ...options });
      ok(run);
      assert.match(said(run), refusal, JSON.stringify(options));
      assert.equal(sends(run).length, 0);
    }
    assert.deepEqual(rig.query("select * from giveaways_giveaways"), []);
    assert.deepEqual(timers(rig), []);

    // 3. A date and time: UTC with no zone set, New York's once the server picks it.
    const day = new Date(Date.now() + 2 * DAY).toISOString().slice(0, 10);
    await start(rig, { duration: `${day} 18:00` });
    assert.equal(giveaway(rig, 1).ends_at, Date.parse(`${day}T18:00:00Z`));
    setGeneral(rig, { timezone: "America/New_York" });
    await start(rig, { duration: `${day} 18:00` });
    const offset = Date.parse(`${day}T18:00:00Z`) - Number(giveaway(rig, 2).ends_at);
    assert.ok(offset === -4 * 3_600_000 || offset === -5 * 3_600_000, String(offset));

    // 4. Only staff: Bo is refused until his role is a staff role; Ada, the owner, needs none.
    const refused = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { user: bo });
    assert.match(said(refused), /^Only staff can run giveaways\. The server's owner can add staff roles in \/settings, on the General page\.$/);
    assert.equal(sends(refused).length, 0);
    setGeneral(rig, { staffRoles: [IDS.roleB] });
    rig.roles.set(IDS.bo, new Set([IDS.roleB]));
    const staff = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { user: bo });
    assert.equal(sends(staff).length, 1);
    assert.match(said(staff), /Posted giveaway #3/);
    assert.doesNotMatch(said(staff), /To ping a role/, "only the server's first giveaway has the tip");

    // 29. 25 running is the most in a server; another server starts as it likes.
    for (let n = 4; n <= 25; n++) {
      rig.exec("insert into giveaways_giveaways (guild_id, number, channel_id, message_id, host_id, host_name, prize, about, winners, level, status, starts_at, ends_at, shown_at, seed) values (?, ?, ?, '1', ?, 'Ada', 'x', '', 1, 0, 'running', 0, ?, 0, '0')",
        IDS.guildA, n, IDS.general, IDS.ada, Date.now() + DAY);
    }
    const full = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" });
    assert.match(said(full), /^This server has 25 giveaways running, the most at once\. End or cancel one first\.$/);
    const other = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(said(other), /Posted giveaway #1 in <#200000000000000011>/);

    // 25. The channel refuses: the reply says so; no row, no timer.
    rig.refuse.set(IDS.otherGeneral, "this bot isn't added to channel 200000000000000011");
    const before = timers(rig).length;
    const blocked = await rig.command("giveaway start", { prize: "Nitro", duration: "1h" }, { guild: IDS.guildB, channel: IDS.otherGeneral });
    assert.match(said(blocked), /^I couldn't post the giveaway\. The bot isn't added to <#200000000000000011>\. Add it there, or pick another channel\.$/);
    assert.equal(rig.query("select count(*) as n from giveaways_giveaways where guild_id = ?", IDS.guildB)[0]!.n, 1);
    assert.equal(timers(rig).length, before);
  } finally { rig.close(); }
});
