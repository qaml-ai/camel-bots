// Press the giveaways page in one server and the corresponding Discord control in another. Compare the saved
// giveaway, entrants, draw, public posts and jobs. A refused winner DM must leave the draw and claim intact.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { AppDmsStopped } from "../src/discord/dm-stops.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { assembleTemplate } from "../src/templates/assemble.ts";
import { PAGE } from "../templates/lib/giveaways/config.ts";
import { SETTINGS } from "../templates/lib/giveaways/settings.ts";
import type { Giveaway, Winner } from "../templates/lib/giveaways/store.ts";
import { components, IDS, TemplateRig, textOf, type PageAs, type Run } from "./template-harness.ts";
import { ADA, BO, CY, CHANNELS, DAY, GUILD, P, ROLES, ROLE_NAMES, fireUntil, seed, setSettings, type Person } from "./templates-giveaways-page-seed.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 180_000 };
const drawSeed = "0123456789abcdef0123456789abcdef";
const forbidden = /<[@#]|<t:|<\/|\b\d{15,}\b/;
const refusals: string[] = [];

function ok(run: Run) {
  assert.equal(run.outcome.ok, true, run.outcome.error);
  return run;
}
function done(run: Run, words: string) {
  assert.deepEqual(ok(run).outcome.result, { done: words });
  assert.doesNotMatch(words, forbidden);
}
function refused(run: Run, expected: string | RegExp) {
  assert.equal(run.outcome.ok, false);
  const words = run.outcome.error;
  assert.equal(typeof words, "string");
  refusals.push(words!);
  if (typeof expected === "string") assert.equal(words, expected);
  else assert.match(words!, expected);
}
test.after(() => {
  for (const words of refusals) {
    assert.match(words, /^[A-Z][^\r\n]*\.$/, words);
    assert.ok(words.length <= 200, words);
    assert.doesNotMatch(words, forbidden);
  }
});

async function open(t: TestContext, from: string[] | Record<string, string> = ["giveaways"]) {
  const rig = await TemplateRig.start(from, pool);
  t.after(() => rig.close());
  return rig;
}
async function busyServer(t: TestContext) {
  const rig = await open(t);
  ok(await rig.command("giveaway list"));
  // Seed also draws two giveaways by command. Fix the key before those draws as well as the press under test.
  rig.exec(`create trigger fixture_seed after insert on giveaways_giveaways begin
    update giveaways_giveaways set seed = '${drawSeed}' where guild_id = new.guild_id and number = new.number; end`);
  const { posts } = await seed(rig);
  return { rig, posts };
}
async function twins(t: TestContext) {
  const page = await busyServer(t), card = await busyServer(t);
  return { page: page.rig, card: card.rig, posts: card.posts };
}
const giveaway = (rig: TemplateRig, n: number) => {
  const [g] = rig.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and number = ?", GUILD, n);
  assert.ok(g, `giveaway #${n} exists`);
  return g;
};
const winners = (rig: TemplateRig, n: number) => rig.query<Winner>(
  "select * from giveaways_winners where guild_id = ? and number = ? order by round, drawn_at, user_id", GUILD, n);
const queue = (rig: TemplateRig) => rig.query<{ guild: string; kind: string; lane: string; data: string; tries: number }>(
  "select guild, kind, lane, data, tries from core_queue where module = 'giveaways' order by id");
async function drain(rig: TemplateRig) {
  const at = rig.runs.length;
  await fireUntil(rig, () => queue(rig).length === 0);
  assert.deepEqual(queue(rig), [], "all giveaways jobs drained");
  return rig.runs.slice(at);
}
const sends = (run: Run, channel: string) => run.actions.filter(a => a.type === "send").filter(a => a.channel === channel);
const edits = (run: Run, post: string) => run.actions.filter(a => a.type === "edit").filter(a => a.messageId === post);
const entry = (rig: TemplateRig, user: Person, action: string, giveaway: number) =>
  rig.page("method", "giveaways_entry", { action, giveaway }, { user, rights: "member" });
const manage = (rig: TemplateRig, args: Record<string, unknown>, as: PageAs = {}) =>
  rig.page("method", "giveaways_run", args, as);

/** The twins have independent clocks and Discord message ids. Preserve draw order and whether a time was set. */
function rowsAfter(rig: TemplateRig, n: number) {
  const { starts_at, ends_at, ended_at, late_ms, shown_at, busy_since, message_id, ...row } = giveaway(rig, n);
  assert.match(message_id, /^\d+$/);
  return {
    giveaway: { ...row, ended: ended_at !== null, late: late_ms > 0, busy: busy_since > 0 },
    entries: rig.query("select user_id, name, tickets from giveaways_entries where guild_id = ? and number = ? order by entered_at, user_id", GUILD, n),
    winners: winners(rig, n).map(({ joined_at, drawn_at, claim_by, claimed_at, ...winner }) =>
      ({ ...winner, joined: joined_at !== null, claimableUntilSet: claim_by !== null, claimed: claimed_at !== null })),
    queue: queue(rig),
  };
}

/** Public effects of this press, including any staff log. The card may also update its private confirmation. */
function postsAfter(rig: TemplateRig, n: number, runs: Run[], privateCard?: string) {
  const g = giveaway(rig, n);
  const results = [];
  for (const run of runs) for (const action of run.actions) {
    if (action.type !== "edit" && action.type !== "send") continue;
    if (action.type === "edit") {
      if (action.messageId === privateCard) continue;
      assert.equal(action.messageId, g.message_id, "edited this giveaway's post");
    }
    const words = textOf(action.message).replaceAll(g.message_id, "[post]")
      .replaceAll(`<t:${Math.floor(g.ends_at / 1000)}:`, "<t:ends:");
    results.push({ type: action.type, channel: action.channel, words, buttons: components(action.message).map(b => b.customId) });
  }
  return results;
}
function samePress(page: TemplateRig, card: TemplateRig, n: number, web: Run, discord: Run, privateCard?: string) {
  ok(web);
  ok(discord);
  assert.deepEqual(rowsAfter(page, n), rowsAfter(card, n), `saved rows and jobs of #${n}`);
  assert.deepEqual(postsAfter(page, n, [web]), postsAfter(card, n, [discord], privateCard), `posts of #${n}`);
}

test("Join from the page and the post records one ticket for juno and three for a Server Booster", options, async t => {
  const { page, card, posts } = await twins(t);
  for (const [user, n, tickets, people, allTickets, words] of [
    [P.juno, 13, 1, 13, 15, "You're in! Good luck."],
    [BO, 14, 3, 5, 7, "You're in, with 3 entries thanks to your roles. Good luck!"],
  ] as const) {
    for (const rig of [page, card]) {
      rig.inServer.set(`${GUILD}:${user.id}`, ["view", "send", "history"]);
      rig.exec("update giveaways_giveaways set shown_at = 0 where guild_id = ? and number = ?", GUILD, n);
    }
    const web = await entry(page, user, "join", n);
    const discord = await card.click(`giveaways:join:${n}`, { user, messageId: posts.get(n), channel: giveaway(card, n).channel_id });
    samePress(page, card, n, web, discord);
    done(web, words);
    assert.deepEqual(page.query("select name, tickets from giveaways_entries where guild_id = ? and number = ? and user_id = ?", GUILD, n, user.id),
      [{ name: user.name, tickets }]);
    const g = giveaway(page, n);
    assert.deepEqual([g.entries, g.tickets, g.shown_entries], [people, allTickets, people]);
    assert.equal(edits(web, g.message_id).length, 1);
  }
});

test("Leave removes Cy's entry and updates the post just once", options, async t => {
  const { page, card, posts } = await twins(t);
  const joined = ok(await card.click("giveaways:join:13", { user: CY, channel: CHANNELS.giveaways, messageId: posts.get(13) }));
  const reply = card.lastMessageId(joined);
  assert.ok(components(joined.actions).some(b => b.customId === "giveaways:leave:13"));
  for (const rig of [page, card]) rig.exec("update giveaways_giveaways set shown_at = 0 where guild_id = ? and number = 13", GUILD);
  const web = await entry(page, CY, "leave", 13);
  const discord = await card.click("giveaways:leave:13", { user: CY, channel: CHANNELS.giveaways, messageId: reply });
  samePress(page, card, 13, web, discord, reply);
  done(web, "You left the giveaway for Discord Nitro, 1 month.");
  const g = giveaway(page, 13);
  assert.deepEqual([g.entries, g.tickets, edits(web, g.message_id).length], [11, 13, 1]);
  assert.deepEqual(page.query("select user_id from giveaways_entries where guild_id = ? and number = 13 and user_id = ?", GUILD, CY.id), []);
  refused(await entry(page, CY, "leave", 13), "You're not in that giveaway.");
  assert.deepEqual(rowsAfter(page, 13), rowsAfter(card, 13));
});

test("Claim records Bo's win, queues one notice and sends it to the staff log", options, async t => {
  const { page, card } = await twins(t);
  const announcement = card.runs.flatMap(run => sends(run, CHANNELS.giveaways)).find(a => components(a.message).some(b => b.customId === "giveaways:claim:18"));
  assert.ok(announcement);
  const web = await entry(page, BO, "claim", 18);
  const discord = await card.click("giveaways:claim:18", { user: BO, channel: CHANNELS.giveaways, messageId: announcement.id });
  samePress(page, card, 18, web, discord);
  done(web, "You claimed Mystery game key. Ada will be in touch.");
  for (const rig of [page, card]) {
    const bo = winners(rig, 18).find(w => w.user_id === BO.id);
    assert.equal(bo?.status, "claimed");
    assert.ok(bo.claimed_at && bo.claimed_at > 0);
    assert.deepEqual(queue(rig).map(j => [j.kind, j.lane, JSON.parse(j.data)]), [["claim-notice", "send", { number: 18, name: "Bo", ticket: null }]]);
  }
  const notice = async (rig: TemplateRig) => (await drain(rig)).flatMap(run => sends(run, CHANNELS.log)).map(a => textOf(a.message));
  const notices = await notice(page);
  assert.deepEqual(notices, await notice(card));
  assert.deepEqual(notices, [`🎁 Bo claimed **Mystery game key** (giveaway #18). <@${ADA.id}>, please hand it over.`]);
  refused(await entry(page, BO, "claim", 18), "You've claimed it already.");
  assert.deepEqual(rowsAfter(page, 18), rowsAfter(card, 18));
});

const startArgs = { action: "start", prize: "Pizza party", about: "", winners: 2, giveaways_runs_for: DAY, giveaways_post_channel: CHANNELS.events };

test("Start and /giveaway start post the same two-winner giveaway and set its end timer", options, async t => {
  const { page, card } = await twins(t);
  const before = Date.now();
  const web = await manage(page, startArgs);
  const discord = await card.command("giveaway start", { prize: "Pizza party", duration: "1d", winners: 2, channel: CHANNELS.events });
  samePress(page, card, 21, web, discord);
  done(web, "Posted giveaway #21. It runs for 24 hours.");
  for (const [rig, run] of [[page, web], [card, discord]] as const) {
    const g = giveaway(rig, 21);
    assert.deepEqual([g.prize, g.winners, g.channel_id, g.status], ["Pizza party", 2, CHANNELS.events, "running"]);
    assert.ok(g.ends_at >= before + DAY - 5000 && g.ends_at <= Date.now() + DAY + 5000);
    assert.deepEqual(sends(run, CHANNELS.events).map(a => a.id), [g.message_id]);
    assert.deepEqual(rig.query("select due from core_timers where module = 'giveaways' and guild = ? and kind = 'end' and key = '21'", GUILD), [{ due: g.ends_at }]);
  }
  assert.ok(Math.abs(giveaway(page, 21).ends_at - giveaway(card, 21).ends_at) <= 5000);
});

test("Start explains a missing prize, invalid length, winner count or role, and a channel the manager cannot post in", options, async t => {
  const { rig } = await busyServer(t);
  for (const [change, words] of [
    [{ prize: "   " }, "Say what they win."],
    [{ giveaways_runs_for: 30_000 }, "A giveaway runs from 1 minute to 60 days."],
    [{ winners: 0 }, "Winners must be a whole number from 1 to 20."],
    [{ giveaways_only_role: GUILD }, "Everyone has @everyone. To let everyone enter, leave the role empty."],
  ] as const) refused(await manage(rig, { ...startArgs, ...change }), words);
  rig.inServer.set(`${GUILD}:${BO.id}`, ["manageServer", "view", "history"]);
  refused(await manage(rig, startArgs, { user: BO, rights: "manager" }), "You can't see or post in that channel. Pick another one.");
  assert.deepEqual(rig.query("select number from giveaways_giveaways where guild_id = ? and number > 20", GUILD), []);
});

test("End and /giveaway end draw the same winners, edit the original post and announce them", options, async t => {
  const { page, card } = await twins(t);
  const web = await manage(page, { action: "end", giveaway: 13 });
  const discord = await card.command("giveaway end", { giveaway: 13 });
  samePress(page, card, 13, web, discord);
  const g = giveaway(page, 13), won = winners(page, 13).filter(w => w.status === "won");
  assert.deepEqual([g.status, g.step, won.length], ["ended", "", 2]);
  done(web, `Giveaway #13 ended. Won by ${won.map(w => w.name).join(" and ")}.`);
  const changed = edits(web, g.message_id), news = sends(web, g.channel_id);
  assert.equal(changed.length, 1);
  assert.equal(news.length, 1);
  assert.deepEqual(components(changed[0]!.message).map(b => b.customId), ["giveaways:results:13"]);
  for (const winner of won) {
    assert.ok(textOf(changed[0]!.message).includes(`<@${winner.user_id}>`));
    assert.ok(textOf(news[0]!.message).includes(`<@${winner.user_id}>`));
  }
});

/** #3 and #4 predate the recording host. Give the historical row an editable post in its actual channel. */
async function restorePost(rig: TemplateRig, n: number) {
  const old = giveaway(rig, n);
  const start = ok(await rig.command("giveaway start", { prize: old.prize, duration: "1d", channel: old.channel_id }));
  const [post] = sends(start, old.channel_id);
  assert.ok(post);
  rig.exec(`update giveaways_giveaways set message_id = case when number = ? then ? else ? end
    where guild_id = ? and (number = ? or message_id = ?)`, n, post.id, old.message_id, GUILD, n, post.id);
}

test("Reroll and /giveaway reroll replace tov and can draw for an empty place without naming a winner", options, async t => {
  const { page, card } = await twins(t);
  for (const n of [4, 3]) {
    for (const rig of [page, card]) {
      await restorePost(rig, n);
      if (n === 3) rig.exec("update giveaways_winners set status = 'skipped', reason = 'left' where guild_id = ? and number = 3 and user_id = ?", GUILD, P.noor.id);
    }
    const args: Record<string, string | number> = { giveaway: n };
    if (n === 4) args.member = P.tov.id;
    // Draw for the empty places says so; the command draws for them when no member is named.
    const web = await manage(page, { action: "reroll", ...args, ...(n === 3 ? { empty: true } : {}) });
    const discord = await card.command("giveaway reroll", args);
    samePress(page, card, n, web, discord);
    const g = giveaway(page, n), drawn = winners(page, n);
    const round = n === 4 ? 3 : 2;
    assert.deepEqual([g.status, g.step, g.round], ["ended", "", round]);
    const fresh = drawn.filter(w => w.round === round && w.status === "won");
    assert.equal(fresh.length, 1);
    assert.equal(fresh[0]!.replaces, n === 4 ? P.tov.id : null);
    assert.equal(edits(web, g.message_id).length, 1);
    assert.equal(sends(web, g.channel_id).length, 1);
    if (n === 4) {
      assert.equal(drawn.find(w => w.user_id === P.tov.id)?.status, "replaced");
      done(web, `Drew ${fresh[0]!.name} in place of tov.`);
      refused(await manage(page, { action: "reroll", ...args }), "They aren't one of its winners any more. Reload the page and pick again.");
    } else {
      assert.equal(drawn.filter(w => w.status === "won").length, 2);
      done(web, `Drew ${fresh[0]!.name} for the empty place.`);
    }
  }
});

test("Reroll on a waiting winner's row, pressed from a window loaded before they claimed, is refused and they stay a winner; so is one whose time ran out; Reroll a winner still replaces them", options, async t => {
  const { rig } = await busyServer(t);
  const [key] = rig.query<Giveaway>("select * from giveaways_giveaways where guild_id = ? and number = 18", GUILD);
  // mika entered the game key too and was never drawn, so someone new can be drawn.
  rig.exec("insert into giveaways_entries (guild_id, number, user_id, name, tickets, entered_at) values (?, 18, ?, ?, 1, ?)", GUILD, P.mika.id, P.mika.name, key!.ends_at - 1_000);
  // Staff open #18's window: Bo and Cy are waiting to claim, each with Reroll on their row.
  const drawn = ok(await rig.pageAs("owner", "data", "giveaways_admin", { view: "drawn", giveaway: 18, page: 1, limit: 10 })).outcome.result as { rows: Array<Record<string, unknown>> };
  assert.deepEqual(drawn.rows.map(row => [row.name, row.tag, row.can_reroll]), [["Bo", "Waiting to claim", true], ["Cy", "Waiting to claim", true]]);
  // So the window's Reroll a winner isn't offered: each winner has one Reroll, their row's.
  const window = async () => ok(await rig.pageAs("owner", "data", "giveaways_admin", { view: "one", giveaway: 18 })).outcome.result as Record<string, unknown>;
  assert.deepEqual([(await window()).can_reroll, (await window()).reroll_choices], [false, []]);
  // Cy claims meanwhile. Staff press Reroll on Cy's row as the window still shows it: refused, and nothing changes.
  ok(await rig.click("giveaways:claim:18", { user: CY, channel: CHANNELS.giveaways }));
  const before = rowsAfter(rig, 18);
  const stale = await manage(rig, { action: "reroll", giveaway: 18, member: CY.id, waiting: true });
  refused(stale, "Cy claimed their prize already, so they stay a winner.");
  assert.deepEqual(stale.actions, []);
  assert.deepEqual(rowsAfter(rig, 18), before);
  // Cy, who claimed, has no Reroll on her row now: Reroll a winner offers her alone.
  const claimed = await window();
  assert.deepEqual([claimed.can_reroll, claimed.reroll_choices, claimed.reroll_default], [true, [{ label: "Cy", value: CY.id }], CY.id]);
  // Bo's time to claim runs out before the claim timer has run: Reroll on his row is refused too, and he isn't replaced.
  rig.exec("update giveaways_winners set claim_by = ? where guild_id = ? and number = 18 and user_id = ?", Date.now() - 1_000, GUILD, BO.id);
  const late = rowsAfter(rig, 18);
  refused(await manage(rig, { action: "reroll", giveaway: 18, member: BO.id, waiting: true }), "Bo's time to claim ran out. Reload the page to see where it stands.");
  assert.deepEqual(rowsAfter(rig, 18), late);
  // `waiting` goes only with a winner named: never with Draw for the empty places.
  refused(await manage(rig, { action: "reroll", giveaway: 18, empty: true, waiting: true }), "That didn't work. Reload the page and try again.");
  // Reroll a winner (the pick, no `waiting`) still replaces a winner who claimed, on purpose.
  const picked = await manage(rig, { action: "reroll", giveaway: 18, member: CY.id });
  done(picked, "Drew mika in place of Cy.");
  assert.equal(winners(rig, 18).find(w => w.user_id === CY.id)?.status, "replaced");
});

test("Cancel and the confirmation card drop the entries, edit the post and tell staff who cancelled", options, async t => {
  const { page, card } = await twins(t);
  const ask = ok(await card.command("giveaway cancel", { giveaway: 14 }));
  const confirm = card.lastMessageId(ask);
  assert.ok(components(ask.actions).some(b => b.customId === "giveaways:cancel:14"));
  const web = await manage(page, { action: "cancel", giveaway: 14 });
  const discord = await card.click("giveaways:cancel:14", { user: ADA, messageId: confirm });
  samePress(page, card, 14, web, discord, confirm);
  done(web, "Giveaway #14 is cancelled.");
  const g = giveaway(page, 14);
  assert.deepEqual([g.status, g.ended_by, rowsAfter(page, 14).entries], ["cancelled", "Ada", []]);
  const changed = edits(web, g.message_id);
  assert.equal(changed.length, 1);
  assert.match(textOf(changed[0]!.message), /This giveaway was cancelled\. Nobody won\./);
  assert.deepEqual(components(changed[0]!.message), []);
  assert.deepEqual(sends(web, CHANNELS.log).map(a => textOf(a.message)), ["🛑 Ada cancelled giveaway #14. Nobody won."]);
  refused(await manage(page, { action: "cancel", giveaway: 14 }), "Giveaway #14 was cancelled.");
  refused(await manage(page, { action: "cancel", giveaway: 12 }), "Giveaway #12 has ended already. To change a winner, press Reroll a winner.");
});

const settings = (rig: TemplateRig) => JSON.parse(rig.query<{ value: string }>(
  "select value from core_settings where guild = ? and module = 'giveaways'", GUILD)[0]!.value) as Record<string, unknown>;
const save = (rig: TemplateRig, fields: Record<string, unknown>, was: Record<string, unknown>) =>
  rig.pageAs("owner", "method", "giveaways_settings", { ...fields, was });
/** What the Settings form loads (`was`, summary's settings), and the fields it sends when nothing is changed. */
async function loadedForm(rig: TemplateRig) {
  const was = (ok(await rig.pageAs("owner", "data", "giveaways_admin", {})).outcome.result as { settings: Record<string, unknown> }).settings;
  const fields: Record<string, unknown> = {
    ...(was.channel ? { giveaways_channel: was.channel } : {}), ...(was.log_channel ? { giveaways_log_channel: was.log_channel } : {}),
    giveaways_account_age: was.account_age, giveaways_member_age: was.member_age, giveaways_blocked_roles: was.blocked_roles,
    giveaways_bonus_roles: was.bonus_roles, bonus_entries: was.bonus_entries, giveaways_claim_time: was.claim_time, message: was.message,
  };
  return { was, fields };
}

test("Settings changes only Account age and Staff log, just as their two /settings controls do", options, async t => {
  const { page, card } = await twins(t);
  const before = settings(page), { was } = await loadedForm(page);
  const fields = { giveaways_channel: CHANNELS.giveaways, giveaways_account_age: 3 * DAY, giveaways_member_age: 0,
    giveaways_blocked_roles: [ROLES.muted], giveaways_bonus_roles: [ROLES.booster], bonus_entries: 2,
    giveaways_claim_time: 2 * DAY, message: SETTINGS.message.default };
  const web = ok(await save(page, fields, was));
  const panel = card.lastMessageId(ok(await card.command("settings")));
  ok(await card.click("core:s:ask:giveaways:accountAge", { messageId: panel, modal: "core-value", fields: { value: "3d" } }));
  ok(await card.click("core:s:set:giveaways:logChannel", { messageId: panel, values: [] }));
  const expected = { ...before, accountAge: 3 * DAY, logChannel: null };
  assert.deepEqual(settings(page), expected);
  assert.deepEqual(settings(card), expected);
  const again = await save(page, fields, was);
  done(again, "Nothing changed.");
  assert.ok(!again.sql.some(sql => /^insert into core_settings/i.test(sql)));
  done(web, "Saved: Staff log and Account age to enter.");
});

test("Settings refuses an invalid bonus or a hidden role without writing and restores the default Winner message", options, async t => {
  const { page, card } = await twins(t);
  const before = settings(page), { was } = await loadedForm(page);
  for (const [change, words] of [
    [{ bonus_entries: 11 }, /Extra entries for those roles|1 to 10/],
    [{ giveaways_ping_role: ROLES.booster }, "That didn't work. Reload the page and try again."],
  ] as const) {
    const run = await save(page, { giveaways_account_age: 3 * DAY, ...change }, was);
    refused(run, words);
    assert.ok(!run.sql.some(sql => /^\s*(?:insert|update|delete|replace)\b/i.test(sql) && /core_settings/i.test(sql)));
    assert.deepEqual(settings(page), before);
  }
  const panel = card.lastMessageId(ok(await card.command("settings")));
  for (const message of ["Well done, {winners}!", ""]) {
    // A page opened after the last save: its form starts on the message saved then.
    const web = await save(page, { giveaways_channel: CHANNELS.giveaways, giveaways_log_channel: CHANNELS.log, message }, (await loadedForm(page)).was);
    done(web, "Saved: Winner message.");
    ok(await card.click("core:s:ask:giveaways:message", { messageId: panel, modal: "core-text", fields: { value: message } }));
    const expected = { ...before, message: message || SETTINGS.message.default };
    assert.deepEqual(settings(page), expected);
    assert.deepEqual(settings(card), expected);
  }
});

/**
 * The seed's server as core.checkSettingIn reads it, for the length of `run` (the test server lists no channels and
 * has none of the seed's roles): the seed's text channels and the voice channel Lounge, and the seed's roles by
 * getRole (giveaways has no `roles`, so listRoles is refused and each new role is read alone). Put back after.
 */
async function withServer<T>(run: () => Promise<T>): Promise<T> {
  const host = RecordingDiscordHost.prototype;
  const { listChannels, getRole } = host;
  host.listChannels = async function (guild) {
    if (guild !== GUILD) return listChannels.call(this, guild);
    const listed = [...Object.values(CHANNELS).map(id => [id, "text"] as const), [IDS.lounge, "voice"] as const];
    return listed.map(([id, type], position) => ({ id, guild: GUILD, name: `c${position}`, type, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
  };
  host.getRole = async function (guild, role) {
    const named = guild === GUILD ? ROLE_NAMES[role] : undefined;
    return named ? { id: role, name: named.name, mentionable: false, managed: false } : getRole.call(this, guild, role);
  };
  try { return await run(); } finally { Object.assign(host, { listChannels, getRole }); }
}

test("Settings checks a channel or role that changes as this server's, sent without the page's picker: another server's channel, a voice channel or a role not the server's is refused and saves nothing; the server's own saves after one read each", options, async t => {
  const page = (await busyServer(t)).rig;
  await withServer(async () => {
    const before = settings(page), { was } = await loadedForm(page);
    const kept = { giveaways_channel: CHANNELS.giveaways, giveaways_log_channel: CHANNELS.log, giveaways_blocked_roles: [ROLES.muted], giveaways_bonus_roles: [ROLES.booster] };
    const serverReads = (run: Run) => run.calls.filter(call => ["listChannels", "listRoles", "getChannel", "getRole"].includes(call.method)).map(call => call.method);
    // The same channels and roles as saved: nothing to check, so no read of the server.
    const same = await save(page, kept, was);
    done(same, "Nothing changed.");
    assert.deepEqual(serverReads(same), []);
    // rig.pageAs runs the method as any call would, without the page API's picker check (the page test's picker test):
    // a bot can have this method without the page. Each no is /settings' words, and saves nothing.
    for (const [change, words, reads] of [
      // Not listed, so read on its own: getChannel needs `channels`, which giveaways hasn't, so another server's is a no.
      [{ giveaways_channel: IDS.otherGeneral }, "Giveaway channel takes a channel of this server that the bot can see (text or announcement), or none.", ["listChannels", "getChannel"]],
      // Listed, of a kind the setting doesn't take.
      [{ giveaways_log_channel: IDS.lounge }, "Staff log takes a channel of this server that the bot can see (text), or none.", ["listChannels"]],
      // The booster role is saved already, so only the new one is read.
      [{ giveaways_bonus_roles: [ROLES.booster, "400000000000000099"] }, "Roles with extra entries takes up to 10 roles of this server.", ["listRoles", "getRole"]],
      // @everyone (the server's id), with no read.
      [{ giveaways_blocked_roles: [ROLES.muted, GUILD] }, "Roles that can't enter takes up to 10 roles of this server.", []],
      // Not an id at all: the shape's own words, with no read.
      [{ giveaways_channel: "not-a-channel" }, "Giveaway channel takes a channel, or none.", []],
    ] as const) {
      const run = await save(page, { ...kept, ...change }, was);
      refused(run, words);
      assert.deepEqual(serverReads(run), reads, words);
      assert.deepEqual(settings(page), before);
    }
    // A channel and a role list of this server that change: one read of its channels, and the new role read alone.
    const moved = await save(page, { ...kept, giveaways_channel: CHANNELS.events, giveaways_bonus_roles: [ROLES.booster, ROLES.level] }, was);
    done(moved, "Saved: Giveaway channel and Roles with extra entries.");
    assert.deepEqual(serverReads(moved), ["listChannels", "listRoles", "getRole"]);
    assert.deepEqual(settings(page), { ...before, channel: CHANNELS.events, bonusRoles: [ROLES.booster, ROLES.level] });
  });
});

test("Settings from a tab opened before a /settings change saves only what that tab changed, and keeps the newer setting", options, async t => {
  const { rig } = await busyServer(t);
  // Bo's tab opens Settings, with Account age at its 7 days.
  const { was, fields } = await loadedForm(rig);
  assert.equal(fields.giveaways_account_age, 7 * DAY);
  // Then Ada sets Account age to 3 days in /settings.
  const panel = rig.lastMessageId(ok(await rig.command("settings")));
  ok(await rig.click("core:s:ask:giveaways:accountAge", { messageId: panel, modal: "core-value", fields: { value: "3d" } }));
  const newer = settings(rig);
  assert.equal(newer.accountAge, 3 * DAY);
  const writes = (run: Run) => run.sql.filter(sql => /^\s*(?:insert|update|delete|replace)\b/i.test(sql) && /core_settings/i.test(sql));
  // Bo saves without changing anything: the 7 days his form still holds are not put back.
  const untouched = await save(rig, fields, was);
  done(untouched, "Nothing changed.");
  assert.deepEqual(writes(untouched), []);
  assert.deepEqual(settings(rig), newer);
  // Bo changes only Time to claim a prize: that is saved, and Account age keeps Ada's 3 days.
  done(await save(rig, { ...fields, giveaways_claim_time: DAY }, was), "Saved: Time to claim a prize.");
  assert.deepEqual(settings(rig), { ...newer, claimTime: DAY });
  // A save without what its form loaded, or whose `was` names a setting the form hasn't (Ping a role is off here),
  // is refused before anything is checked or saved.
  for (const stale of [undefined, { ...was, ping_role: ROLES.booster }]) {
    const run = await rig.pageAs("owner", "method", "giveaways_settings", { ...fields, giveaways_claim_time: 3 * DAY, ...(stale ? { was: stale } : {}) });
    refused(run, "That didn't work. Reload the page and try again.");
    assert.deepEqual(writes(run), []);
  }
  assert.deepEqual(settings(rig), { ...newer, claimTime: DAY });
});

/** A one-place giveaway in #events that Bo, Cy and juno entered, with a staff log. */
async function smallGiveaway(t: TestContext) {
  const rig = await open(t);
  setSettings(rig, { channel: CHANNELS.events, logChannel: CHANNELS.log });
  const started = ok(await rig.command("giveaway start", { prize: "Game key", duration: "1d" }));
  const [post] = sends(started, CHANNELS.events);
  assert.ok(post);
  for (const user of [BO, CY, P.juno]) {
    rig.exec("update giveaways_giveaways set shown_at = 0 where guild_id = ? and number = 1", GUILD);
    ok(await rig.click("giveaways:join:1", { channel: CHANNELS.events, user, messageId: post.id }));
  }
  rig.exec("update giveaways_giveaways set seed = ? where guild_id = ? and number = 1", drawSeed, GUILD);
  return { rig, post };
}
const settledRound = (rig: TemplateRig) => () => giveaway(rig, 1).step === "";

test("Draw for the empty places from a window that wasn't read again is refused once the place is filled, and never replaces the winner", options, async t => {
  const { rig } = await smallGiveaway(t);
  ok(await manage(rig, { action: "end", giveaway: 1 }));
  await fireUntil(rig, settledRound(rig));
  // The one winner drawn had left the server: the place is empty, and two people were never drawn.
  rig.exec("update giveaways_winners set status = 'skipped', reason = 'left' where guild_id = ? and number = 1", GUILD);
  const window = ok(await rig.pageAs("owner", "data", "giveaways_admin", { view: "one", giveaway: 1 })).outcome.result as Record<string, unknown>;
  assert.deepEqual([window.can_draw_empty, window.can_reroll, window.empty_line], [true, false, "1 place is empty. The bot draws a winner for each from the people never drawn."]);
  // Two staff have this window open. Ada presses Draw winners: someone new is drawn for the place.
  const press = { action: "reroll", giveaway: 1, empty: true };
  const first = await manage(rig, press);
  await fireUntil(rig, settledRound(rig));
  const won = winners(rig, 1).filter(w => w.status === "won");
  assert.equal(won.length, 1);
  done(first, `Drew ${won[0]!.name} for the empty place.`);
  // Bo, a manager with the same window open, presses it next: refused, and the winner keeps the prize.
  rig.inServer.set(`${GUILD}:${BO.id}`, ["manageServer", "view", "send"]);
  const before = rowsAfter(rig, 1);
  const stale = await manage(rig, press, { user: BO, rights: "manager" });
  refused(stale, "There are no empty places left. Someone already drew for them.");
  assert.deepEqual(stale.actions, []);
  assert.deepEqual(rowsAfter(rig, 1), before);
  // Reroll a winner always names the winner it replaces.
  refused(await manage(rig, { action: "reroll", giveaway: 1 }), "Pick which winner to replace.");
  assert.deepEqual(rowsAfter(rig, 1), before);
});

test("End on a giveaway whose post was deleted cancels it for good, says so, and the draw never runs again", options, async t => {
  const { rig, post } = await smallGiveaway(t);
  // Staff deleted the post: Discord answers every edit of it with Unknown Message.
  rig.refusals.set(`edit:${post.id}`, "Unknown Message");
  const at = rig.runs.length;
  done(await manage(rig, { action: "end", giveaway: 1 }), "Its post was deleted, so the giveaway was cancelled.");
  assert.deepEqual([giveaway(rig, 1).status, giveaway(rig, 1).step], ["cancelled", ""]);
  assert.deepEqual(rig.query("select user_id from giveaways_entries where guild_id = ? and number = 1", GUILD), []);
  assert.deepEqual(rig.query("select kind from core_timers where module = 'giveaways' and guild = ? and key = '1'", GUILD), []);
  // Every alarm left fires: nothing draws it again, and the staff log has its one line.
  for (let i = 0; i < 10; i++) if (!(await rig.alarm())) break;
  assert.equal(giveaway(rig, 1).status, "cancelled");
  assert.deepEqual(rig.runs.slice(at).flatMap(run => sends(run, CHANNELS.log)).map(a => textOf(a.message)), ["🗑️ Giveaway #1's post was deleted, so it was cancelled."]);
  assert.deepEqual(rig.runs.slice(at).flatMap(run => sends(run, CHANNELS.events)), []);
  refused(await manage(rig, { action: "end", giveaway: 1 }), "Giveaway #1 was cancelled.");
  refused(await entry(rig, CY, "join", 1), "That giveaway isn't open to join.");
});

/** A fresh two-person draw makes every DM, announcement, log and claim in this rig belong to this giveaway. */
async function dmRound(t: TestContext, mode: "on" | "off", refusal?: string) {
  const { files } = await assembleTemplate(["giveaways"]);
  if (mode === "on") {
    const path = "lib/giveaways/config.ts", off = "export const GIVEAWAYS_DM: boolean = false;";
    assert.ok(files[path]!.includes(off));
    files[path] = files[path]!.replace(off, "export const GIVEAWAYS_DM: boolean = true;");
  }
  const rig = await open(t, files);
  setSettings(rig, { channel: CHANNELS.events, logChannel: CHANNELS.log, claimTime: 2 * DAY });
  if (refusal) rig.refusals.set("dm", refusal);
  const started = ok(await rig.command("giveaway start", { prize: "Game key", duration: "1d", winners: 2 }));
  const [post] = sends(started, CHANNELS.events);
  assert.ok(post);
  for (const user of [BO, CY]) {
    rig.exec("update giveaways_giveaways set shown_at = 0 where guild_id = ? and number = 1", GUILD);
    ok(await rig.click("giveaways:join:1", { channel: CHANNELS.events, user, messageId: post.id }));
  }
  rig.exec("update giveaways_giveaways set seed = ? where guild_id = ? and number = 1", drawSeed, GUILD);
  const at = rig.runs.length;
  const end = ok(await manage(rig, { action: "end", giveaway: 1 }));
  assert.deepEqual(end.calls.filter(call => call.method === "dm"), [], "the page queues winner DMs for later");
  const settled = () => {
    const g = giveaway(rig, 1);
    return g.status === "ended" && g.step === "";
  };
  await fireUntil(rig, settled);
  assert.ok(settled(), "the round settled");
  const g = giveaway(rig, 1), won = winners(rig, 1);
  assert.deepEqual(won.map(w => [w.user_id, w.status]), [[BO.id, "won"], [CY.id, "won"]]);
  assert.ok(won.every(w => w.claim_by && w.claim_by > Date.now()));
  const endRuns = rig.runs.slice(at);
  const recipients = mode === "on" ? [BO.id, CY.id] : [];
  // If settling took an alarm, it may already have drained a job. Each winner must be accounted for once.
  const attempted = endRuns.flatMap(run => run.calls.filter(call => call.method === "dm").map(call => call.args[0]));
  const pending = queue(rig).map(job => {
    assert.deepEqual([job.kind, job.lane, job.tries], ["dm", "dm", 0]);
    return JSON.parse(job.data).user as string;
  });
  assert.deepEqual([...attempted, ...pending].sort(), recipients);
  const announcements = endRuns.flatMap(run => sends(run, g.channel_id));
  const changes = endRuns.flatMap(run => edits(run, post.id));
  assert.equal(announcements.length, 1, "one winner announcement");
  assert.equal(changes.length, 1, "the original post shows the result");
  assert.equal(changes[0]!.channel, g.channel_id);
  const news = announcements[0]!.message;
  for (const user of [BO, CY]) assert.ok(textOf(news).includes(`<@${user.id}>`), user.name);
  assert.deepEqual(components(news).map(b => [b.customId, b.label]), [["giveaways:claim:1", "Claim"]]);
  assert.deepEqual(components(changes[0]!.message).map(b => b.customId), ["giveaways:results:1"]);
  const publicPosts = postsAfter(rig, 1, endRuns).filter(a => a.channel === g.channel_id);
  await drain(rig);
  const staff = rig.runs.slice(at).flatMap(run => sends(run, CHANNELS.log)).map(a => textOf(a.message));
  for (const user of [BO, CY]) {
    const lines = staff.flatMap(message => message.split("\n")).filter(line => line.startsWith(`Couldn't DM ${user.name}.`));
    assert.equal(lines.length, refusal ? 1 : 0, `DM failure logged for ${user.name}`);
  }
  const admin = ok(await rig.pageAs("owner", "data", "giveaways_admin", { view: "one", giveaway: 1 })).outcome.result;
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data.giveaways_admin!.output!, admin), null);
  const detail = admin as Record<string, unknown>;
  if (mode === "on") assert.equal(detail.dm_line, PAGE.dmLine);
  else assert.ok(!Object.hasOwn(detail, "dm_line"));
  const afterDraw = rowsAfter(rig, 1);
  done(await entry(rig, CY, "claim", 1), "You claimed Game key. Ada will be in touch.");
  await drain(rig);
  const cy = winners(rig, 1).find(w => w.user_id === CY.id);
  assert.equal(cy?.status, "claimed");
  assert.ok(cy.claimed_at);
  const dms = rig.runs.flatMap(run => run.calls.filter(call => call.method === "dm"));
  assert.deepEqual(dms.map(call => call.args[0]).sort(), recipients);
  for (const call of dms) assert.match(textOf(call.args[1]), /You won \*\*Game key\*\*/);
  const delivered = rig.runs.flatMap(run => run.actions.filter(a => a.type === "discord" && a.note?.includes(" a DM:")));
  assert.equal(delivered.length, refusal ? 0 : recipients.length, "successful DM deliveries");
  // Count the whole drain, including the claim notice: a delivery failure must never post a second announcement.
  assert.equal(rig.runs.slice(at).flatMap(run => sends(run, CHANNELS.events)).length, 1);
  return { afterDraw, afterClaim: rowsAfter(rig, 1), publicPosts, done: end.outcome.result };
}

for (const [reason, refusal] of [
  ["recipient has not used the bot", camelRuleMessage.camel_app_dm_not_used],
  ["bot or owner reached the DM cap", camelRuleMessage.camel_app_dm_count],
  ["Camel's app reached the hourly ceiling", camelRuleMessage.camel_app_dm_ceiling],
  ["Discord stopped DMs from Camel's app", new AppDmsStopped("camel", 20026, null).message],
] as const) {
  test(`A winner DM refused because ${reason} is attempted once, logged, and leaves the draw and claim intact`, options, async t => {
    const delivered = await dmRound(t, "on");
    const declined = await dmRound(t, "on", refusal);
    assert.deepEqual(declined, delivered);
  });
}

test("with winner DMs off, the draw and claim work and the giveaway window omits the DM line", options, async t => {
  await dmRound(t, "off");
});
