// Press a Discord card in one server and the corresponding dashboard button in an identical server.
import { test } from "node:test";
import assert from "node:assert/strict";
import { CAMEL_APP_RULES, camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { PREVIEW_ROLES } from "../src/app/preview.ts";
import { CAMEL_KICKS_PER_DAY, CAMEL_KICKS_PER_HOUR, TEXT } from "../templates/lib/verification/config.ts";
import { IDS, components, lastMessage, textOf, type PagePerson, type Person, type Run, type TemplateRig } from "./template-harness.ts";
import { checkRunsAndClose, A, DAY, HOUR, MINUTE, JOINED, TIMED_OUT, LOGS, STAFF, VERIFY, account, ada, answer, bo, calls, configure, cy,
  denyCard, drain, fire, general, member, method, ok, options, press, putMember, read, server, setUp, shown, start, tap, type Args } from "./templates-verification-rig.ts";

checkRunsAndClose();

const role = "100000000000000012", moderator = "100000000000000011";
const own = "That's your own record. Ask another staff member to do it.";
const kick = "You need Kick Members to remove them from the server. Deny without removing them, or ask someone who has it.";
const busy = "Discord didn't answer. Try again in a minute.";
const denied = "Turned away. They see your reason the next time they press Verify.";
const approved = "Approved. They get a ping in the verify channel.";
const reload = "This page is out of date. Reload it and try again.";
const outcomes = new Set<string>();
function done(run: Run, words: string) {
  ok(run); assert.deepEqual(run.outcome.result, { done: words });
  outcomes.add((run.outcome.result as { done: string }).done);
}
function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.reason, run.outcome.error, run.actions], ["refused", words, []]);
  outcomes.add(run.outcome.error!);
}
const act = (rig: TemplateRig, action: string, args: Args = {}, who: PagePerson = "owner") => method(rig, "act", { action, ...args }, who);
const settings = (rig: TemplateRig, part: string, args: Args = {}) => method(rig, "settings", { part, ...args });
const jobs = (rig: TemplateRig) => rig.query<{ kind: string; data: string; tries: number }>("select kind,data,tries from core_queue order by id");
const state = (rig: TemplateRig) => ({
  members: rig.query("select * from verification_members order by user_id"), events: rig.query("select * from verification_events order by kind,user_id,at"),
  links: rig.query("select * from verification_links order by user_id"), jobs: jobs(rig), settings: rig.query("select * from core_settings order by module"),
  servers: rig.query("select * from verification_servers"), timers: rig.query("select * from core_timers order by kind,key"), roles: [...rig.roles].map(([id, held]) => [id, [...held].sort()]),
});
async function ready(build: Parameters<typeof start>[0] = {}) {
  const rig = await start(build);
  // Use the same real Member role in both twins, so role order and every grant can be compared by id.
  const setup = await rig.command("verify setup");
  ok(await rig.click(`verification:setup:role:${ada.id}`, { messageId: shown(rig, setup), channel: VERIFY, values: [role] }));
  configure(rig, { staffChannel: STAFF, logChannel: LOGS, challenge: "button", newAccounts: 0, beforeSetup: false,
    review: "everyone", checkNames: false, minecraftRequired: false });
  return rig;
}
async function waitForStaff(rig: TemplateRig, user: Person) {
  ok(await press(rig, user));
  const r = member(rig, user.id)!;
  assert.equal(r.status, "pending");
  assert.ok(r.review_message);
  return r.review_message as string;
}
function link(rig: TemplateRig, id: string) {
  rig.exec("insert into verification_links (guild_id,user_id,game,account_id,account_name,edition,linked_at) values (?,?,'minecraft','grove','Grove','Java',?)", A, id, Date.now());
}
// Compare whole rows and outbound payloads. Only Discord's randomly assigned message ids and real clock times differ.
function effects(rig: TemplateRig, run: Run) {
  const names = new Map<string, string>();
  const data = state(rig);
  for (const row of data.members) if (row.review_message) names.set(String(row.review_message), `review for ${row.user_id}`);
  const panel = server(rig)!;
  if (panel.alert_message) names.set(panel.alert_message, "raid alert");
  names.set(panel.panel_message, "panel");
  const clean = (value: unknown): unknown => {
    if (typeof value === "number" && value > 1e12) return "<time>";
    if (typeof value === "string") return names.get(value) ?? value.replace(/<t:\d+:R>/g, "<time>");
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, v]) => [key, clean(v)]));
    return value;
  };
  return clean({ members: data.members, events: data.events, links: data.links, jobs: data.jobs, roles: data.roles,
    writes: run.calls.filter(c => ["send", "addRole", "removeRole", "kick"].includes(c.method) || c.method === "edit" && names.has(String(c.args[1]))) });
}
const actions = ["approve", "deny", "verify", "remove", "reset", "unlink"] as const;
type Action = typeof actions[number];
const cardId = (action: Action, id: string) => `verification:${({ approve: "ok", deny: "no", verify: "rec:v", remove: "rec:r", reset: "rec:x", unlink: "rec:u" })[action]}:${id}`;
function card(rig: TemplateRig, action: Action, target: Person, user: Person = ada, reason = "", remove = false) {
  const messageId = member(rig, target.id)?.review_message;
  return action === "deny" ? denyCard(rig, target.id, reason, remove, user, messageId)
    : rig.click(cardId(action, target.id), { user, channel: STAFF, ...(action === "approve" && messageId ? { messageId } : {}) });
}

test("approve, deny, deny and remove, verify now, remove verification, reset and unlink agree with their cards down to roles, events, jobs, review edits, log lines and pings", options, async () => {
  const left = await ready({ kicks: true, game: true }), right = await ready({ kicks: true, game: true });
  for (const [i, [action, words, remove]] of ([
    ["approve", approved, false], ["deny", denied, false], ["deny", "Turned away. They're being removed from the server too.", true],
    ["verify", "Verified. They have the Verified role now.", false], ["remove", "Their verification is removed. They verify again from the start.", false],
    ["reset", "Reset. Their misses, breaks and any denial are cleared.", false], ["unlink", "Their Minecraft name is unlinked.", false],
  ] as const).entries()) {
    const p = account(90 + i, `Fern ${i}`), reason = "Please read the welcome post.";
    JOINED.set(p.id, Date.now() - 2 * HOUR);
    for (const rig of [left, right]) {
      if (remove) {
        rig.inServer.set(`${A}:${bo.id}`, ["manageServer", "kick"]);
        rig.roles.set(bo.id, new Set([moderator]));
      }
      if (action === "approve" || action === "deny") await waitForStaff(rig, p);
      if (action === "remove") { rig.roles.set(p.id, new Set([role])); putMember(rig, p, { status: "verified" }); }
      if (action === "reset") {
        putMember(rig, p, { status: "denied", deny_reason: reason, break_until: Date.now() + HOUR });
        rig.exec("insert into verification_events (guild_id,user_id,kind,at) values (?,?,'miss',?)", A, p.id, Date.now());
      }
      if (action === "unlink") link(rig, p.id);
    }
    const byCard = await card(left, action, p, remove ? bo : ada, reason, remove);
    const byPage = await act(right, action, { member: p.id, ...(action === "deny" ? { remove, reason } : {}) }, remove ? "manager" : "owner");
    ok(byCard); done(byPage, words);
    assert.deepEqual(effects(right, byPage), effects(left, byCard), action);
    if (action === "approve" || action === "deny") {
      assert.equal(calls(byPage, "edit")[0]?.args[1], member(right, p.id)!.review_message);
      assert.deepEqual(components(calls(byPage, "edit")[0]!.args[2]), []);
      assert.deepEqual(calls(byPage, "send").map(c => c.args[0]).sort(), [LOGS, VERIFY].sort());
      assert.ok(JSON.stringify(calls(byPage, "send").find(c => c.args[0] === VERIFY)).includes(`<@${p.id}>`));
      assert.equal(member(right, p.id)!.status, action === "approve" ? "verified" : "denied");
      if (action === "deny") assert.equal(member(right, p.id)!.deny_reason, reason);
    }
    if (action === "approve" || action === "verify") assert.equal(right.roles.get(p.id)?.has(role), true);
    if (action === "remove") assert.equal(right.roles.get(p.id)?.has(role), false);
    if (action === "reset") assert.deepEqual([member(right, p.id)!.break_until, member(right, p.id)!.deny_reason, right.query("select at from verification_events where user_id = ? and kind = 'miss'", p.id)], [0, null, []]);
    if (action === "unlink") assert.deepEqual(right.query("select * from verification_links where user_id = ?", p.id), []);
    if (remove) {
      assert.deepEqual(jobs(right).map(j => [j.kind, JSON.parse(j.data)]), [["kick", { user: p.id, reason }]]);
      for (const rig of [left, right]) assert.deepEqual((await drain(rig)).flatMap(r => calls(r, "kick")).map(c => c.args[1]), [p.id]);
    }
  }
});

test("Deny everyone waiting uses the confirmation's cutoff on both surfaces and queues only the older cards", options, async () => {
  const left = await ready(), right = await ready();
  const early = [account(35, "Sage"), account(40, "Tess")], late = account(50, "Rory");
  for (const rig of [left, right]) for (const user of early) await waitForStaff(rig, user);
  const list = await left.command("verify pending");
  const ask = await left.click("verification:pend:all", { messageId: shown(left, list) });
  const yes = String(components(lastMessage(ask)).find(c => String(c.customId).startsWith("verification:pend:yes:"))?.customId);
  assert.match(yes, /^verification:pend:yes:\d+$/);
  const cutoff = Number(yes.split(":").at(-1)), before = (await read(right, "overview")).newest_wait_at;
  for (const rig of [left, right]) {
    await waitForStaff(rig, late);
    rig.exec("update verification_members set at = ? where user_id = ?", Math.max(cutoff, before) + 100, late.id);
  }
  const card = await left.click(yes, { messageId: shown(left, ask) }), page = await act(right, "deny_all", { before });
  ok(card); done(page, "Turned away 2. 1 person who started waiting since is still waiting.");
  assert.deepEqual(effects(left, card), effects(right, page));
  for (const rig of [left, right]) {
    assert.deepEqual(jobs(rig).map(j => [j.kind, JSON.parse(j.data).user]).sort(), early.map(p => ["card", p.id]).sort());
    const edits = (await drain(rig)).flatMap(r => calls(r, "edit"));
    assert.deepEqual(edits.map(c => c.args[1]).sort(), early.map(p => member(rig, p.id)!.review_message).sort());
    assert.deepEqual((await read(rig, "people", { view: "waiting" })).rows.map((r: Args) => r.id), [late.id]);
    assert.match(answer(await rig.command("verify pending")), new RegExp(`Waiting for staff \\(1\\)[\\s\\S]*${late.id}`));
  }
});

const raid = (rig: TemplateRig) => JSON.parse(String(rig.query("select value from core_settings where guild = ? and module = 'core.raid'", A)[0]?.value ?? "{}")).on;
test("starting, extending and ending raid mode post one named alert, extend its actual expiry and edit that alert; repost sends a new panel to the stored channel", options, async () => {
  const left = await ready(), right = await ready();
  for (const [i, rig] of [left, right].entries()) {
    const on = i ? await act(rig, "raid_on", { verification_raidFor: 90 * MINUTE }) : await rig.command("verify raid", { state: "on", for: "90m" });
    if (i) done(on, "Raid mode is on for an hour."); else ok(on);
    assert.equal(raid(rig).reason, "Ada turned it on.");
    const alert = server(rig)!.alert_message;
    assert.equal(on.actions.filter(a => a.type === "send" && a.channel === STAFF).length, 1);
    const was = raid(rig).until, before = Date.now();
    const keep = i ? await act(rig, "raid_keep") : await rig.click("verification:raid:keep", { channel: STAFF, messageId: alert });
    if (i) done(keep, "Raid mode stays on for 2 more hours."); else ok(keep);
    assert.ok(raid(rig).until > was && raid(rig).until >= before + 2 * HOUR && raid(rig).until <= Date.now() + 2 * HOUR);
    assert.deepEqual(calls(keep, "edit").map(c => c.args.slice(0, 2)), [[STAFF, alert]]);
    assert.deepEqual(calls(keep, "send"), []);
    const end = i ? await act(rig, "raid_end") : await rig.click("verification:raid:end", { messageId: alert, channel: STAFF });
    if (i) done(end, "Raid mode is off."); else ok(end);
    assert.equal(raid(rig), undefined);
    const edit = calls(end, "edit")[0]!;
    assert.deepEqual(edit.args.slice(0, 2), [STAFF, alert]);
    assert.deepEqual(components(edit.args[2]), []);
    assert.match(textOf(edit.args[2]), /Raid mode is off/);
    const old = server(rig)!.panel_message;
    const post = i ? await act(rig, "post_panel") : await rig.click(`verification:setup:post:${ada.id}`, { channel: VERIFY });
    if (i) done(post, "Posted the Verify button again in the verify channel."); else ok(post);
    assert.deepEqual(calls(post, "send").map(c => c.args[0]), [VERIFY]);
    assert.notEqual(server(rig)!.panel_message, old);
    assert.equal(server(rig)!.panel_message, post.actions.find(a => a.type === "send")?.id);
  }
});

test("staff cannot approve, deny, verify, remove, reset or unlink their own record from either surface", options, async () => {
  const rig = await ready({ game: true, kicks: true });
  putMember(rig, ada, { status: "pending", at: Date.now() }); link(rig, ada.id);
  assert.equal(TEXT.ownRecord, own);
  for (const action of actions) {
    const before = state(rig);
    const run = await card(rig, action, ada);
    ok(run);
    if (action === "approve" || action === "deny") assert.equal(answer(run), own);
    else assert.ok(answer(run).split("\n").includes(`> ${own}`), answer(run));
    refused(await act(rig, action, { member: ada.id }), own);
    assert.deepEqual(state(rig), before);
  }
});

test("also removing needs Kick Members, a higher role and a successful role read on both surfaces; taking verification checks the same hierarchy", options, async () => {
  const rig = await ready({ kicks: true });
  await waitForStaff(rig, cy);
  assert.equal(TEXT.needKick, kick);
  rig.roles.set(bo.id, new Set([role])); rig.roles.set(cy.id, new Set([moderator]));
  const hierarchy = "You can only kick members whose highest role is below yours.";
  for (const [i, words] of [kick, hierarchy, hierarchy, busy].entries()) {
    rig.inServer.set(`${A}:${bo.id}`, i ? ["manageServer", "kick"] : ["manageServer"]);
    rig.roles.set(cy.id, new Set([i === 2 ? role : moderator]));
    if (i === 3) rig.refusals.set("listRoles", "Discord unavailable");
    const before = state(rig);
    const run = await card(rig, "deny", cy, bo, "Read the rules.", true);
    ok(run); assert.equal(answer(run), words);
    refused(await act(rig, "deny", { member: cy.id, remove: true, reason: "Read the rules." }, "manager"), words);
    assert.deepEqual(state(rig), before);
    assert.deepEqual(calls(run, "kick"), []);
  }
  rig.refusals.clear();
  rig.roles.get(cy.id)!.add(role);
  const before = state(rig), words = "You can only take roles from members whose highest role is below yours.";
  const no = await card(rig, "remove", cy, bo);
  assert.ok(answer(no).split("\n").includes(`> ${words}`), answer(no));
  refused(await act(rig, "remove", { member: cy.id }, "manager"), words);
  assert.deepEqual(state(rig), before);
});

test("act explains stale decisions by name or You, absent members, missing links, raid state and a panel it cannot post; each refusal leaves the stored state alone", options, async () => {
  const rig = await start(), p = account(185, "Del"), named = account(160, "Alex Reed");
  async function no(action: string, args: Args, words: string) {
    const before = state(rig); refused(await act(rig, action, args), words); assert.deepEqual(state(rig), before);
  }
  await no("post_panel", {}, "Verification isn't set up yet. Run /setup in Discord first.");
  await setUp(rig); configure(rig, { staffChannel: STAFF });
  rig.refuse.set(VERIFY, "Missing Permissions");
  await no("post_panel", {}, "The bot couldn't post in the verify channel. Add the bot to that channel, then try again.");
  rig.refuse.clear();
  await no("approve", { member: p.id }, "They aren't waiting for staff any more. Reload the page to see where they are.");
  await no("reset", { member: p.id }, "There's nothing to reset for them. Reload the page to see where they are.");
  await no("approve", { member: "old" }, reload);
  await no("deny_all", {}, reload);
  await no("deny_all", { before: Date.now() }, "Nobody is waiting for staff now.");
  await no("unlink", { member: p.id }, "They have no Minecraft name linked.");
  await no("remove", { member: p.id }, "They aren't verified, so there's nothing to remove.");
  rig.roles.set(p.id, new Set([String((await read(rig, "overview")).settings.verification_verifiedRole)]));
  await no("verify", { member: p.id }, "They're verified already.");
  rig.roles.delete(p.id);
  for (const action of ["raid_keep", "raid_end"]) await no(action, {}, "Raid mode isn't on any more.");
  for (const ms of [4 * MINUTE, DAY + MINUTE]) await no("raid_on", { verification_raidFor: ms }, "Pick a length from 5 minutes to 24 hours.");
  ok(await act(rig, "raid_on", { verification_raidFor: 90 * MINUTE }));
  await no("raid_on", {}, "Raid mode is on already. Press Keep it on for 2 hours to make it longer.");
  JOINED.set(p.id, null);
  try { for (const action of ["verify", "remove"]) await no(action, { member: p.id }, "They aren't in the server any more."); }
  finally { JOINED.delete(p.id); }
  putMember(rig, p, { status: "started" });
  for (const [status, end] of [["verified", "already let them in."], ["denied", "already turned them away."]]) {
    for (const [who, label] of [[ada, "You"], [named, "Alex Reed"]] as const) {
      rig.exec("update verification_members set status = ?, by = ? where user_id = ?", status, who.id, p.id);
      for (const action of ["approve", "deny"]) await no(action, { member: p.id }, `${label} ${end}`);
    }
  }
});

test("approval explains a member who left, a role queued and a role refused; verify now also reports the role failure", options, async () => {
  const rig = await ready();
  for (const [failure, words] of [
    ["away", "They left the server. If they come back, they get in with one tap."],
    ["Missing Permissions", "Approved, but the bot couldn't give the Verified role. In Server Settings > Roles, drag the bot's role above it."],
    ["slow down", "Approved. Their roles are on the way, which can take a minute or two."],
  ]) {
    const p = account(90, "Em"); await waitForStaff(rig, p);
    if (failure === "away") JOINED.set(p.id, null); else rig.refuseRoles.set(role, failure);
    done(await act(rig, "approve", { member: p.id }), words);
    JOINED.delete(p.id); rig.refuseRoles.clear();
  }
  await drain(rig);
  rig.refuseRoles.set(role, "Missing Permissions");
  done(await act(rig, "verify", { member: cy.id }), "The bot couldn't give the Verified role. In Server Settings > Roles, drag the bot's role above it.");
});

test("a kick refused by Camel's app holds each removal for an hour, expires after a day, and never exposes the host error", options, async () => {
  assert.deepEqual([CAMEL_KICKS_PER_HOUR, CAMEL_KICKS_PER_DAY], [CAMEL_APP_RULES.kickBanPerHour, CAMEL_APP_RULES.kickBanPerDay]);
  const rig = await ready({ kicks: true });
  const first = account(80, "Mar"), late = account(90, "Moss"), missed = account(70, "Sal"), waiting = account(100, "Ash");
  await waitForStaff(rig, first);
  const cap = new Error(camelRuleMessage.camel_app_kick_ban);
  rig.refusals.set("kick", cap);
  const began = Date.now();
  done(await act(rig, "deny", { member: first.id, remove: true }), "Turned away. They're being removed from the server too.");
  const kicks = (runs: Run[]) => runs.flatMap(run => calls(run, "kick")).map(c => c.args[1]);
  assert.deepEqual(kicks(await drain(rig)), [first.id]);
  assert.deepEqual(jobs(rig), [], "the queue finished the job on its first try");
  const timers = () => rig.query<{ key: string; due: number; data: string }>("select key,due,data from core_timers where module = 'verification' and kind = 'kick' order by key");
  const timer = timers()[0]!;
  assert.equal(timer.key, first.id);
  assert.ok(timer.due >= began + HOUR && timer.due <= Date.now() + HOUR + 2_000);
  assert.ok(JSON.parse(timer.data).held >= began);
  const heldWords = "Removals are paused. Bots on Camel's app can remove 10 people an hour and 30 a day, counting every server and module, and this bot reached that. The bot tries each one again in an hour. A bot on its own app has no such limit. Ask camel-builder to move it.";
  assert.equal(TEXT.kicksHeld, heldWords);
  assert.deepEqual(rig.query("select detail from core_problems where guild = ? and module = 'verification' and purpose = 'kicks'", A), [{ detail: heldWords }]);
  assert.deepEqual((await read(rig, "overview")).problems, [{ id: "kicks", text: heldWords }]);
  // Move 16½ minutes into the hold, far from either minute boundary.
  rig.exec("update core_problems set at = ? where module = 'verification' and purpose = 'kicks'", Date.now() - 16.5 * MINUTE);
  await waitForStaff(rig, waiting);
  const expected = "Nothing changed. This bot reached Camel's app's limit of 10 removals an hour and 30 a day. Try again in 43 minutes, or deny without removing. A bot on its own app has no such limit.";
  assert.equal(TEXT.kickCapped("43 minutes"), expected);
  assert.deepEqual((await read(rig, "people", { view: "waiting" })).rows.map((r: Args) => r.can_kick), [false]);
  const record = await read(rig, "person", { member: waiting.id });
  assert.equal(record.can_kick, false);
  assert.equal(record.missing_line, "The bot can't remove anyone for 43 minutes. Bots on Camel's app can remove 10 people an hour and 30 a day, and this one reached that.");
  const before = state(rig);
  assert.equal(answer(await card(rig, "deny", waiting, ada, "", true)), expected);
  refused(await act(rig, "deny", { member: waiting.id, remove: true }), expected);
  assert.deepEqual(state(rig), before);
  done(await act(rig, "deny", { member: waiting.id }), denied);
  const another = account(98, "Nell");
  await waitForStaff(rig, another);
  ok(await card(rig, "deny", another, ada, "Please read the rules.", false));
  assert.equal(member(rig, another.id)!.status, "denied");
  assert.deepEqual(jobs(rig), []);

  configure(rig, { challenge: "emoji", review: "never", removeAfter: HOUR, removeMisses: true });
  ok(await rig.member("join", { user: late }));
  const removal = await fire(rig, "verification", "remove", late.id);
  assert.deepEqual(kicks([removal]), []);
  assert.deepEqual((await drain(rig)).flatMap(run => run.calls), []);
  for (let i = 1; i <= 5; i++) rig.exec("insert into verification_events (guild_id,user_id,kind,at) values (?,?,'miss',?)", A, missed.id, Date.now() - i * HOUR);
  const miss = await tap(rig, missed, await press(rig, missed), { wrong: true });
  ok(miss); assert.deepEqual(kicks([miss]), []);
  assert.deepEqual((await drain(rig)).flatMap(run => run.calls), []);
  assert.deepEqual(timers().map(t => t.key).sort(), [first.id, late.id, missed.id].sort());
  assert.deepEqual(rig.query("select user_id from verification_events where kind = 'kick'"), []);

  const stale = timers().find(t => t.key === missed.id)!;
  rig.exec("update core_timers set data = ? where module = 'verification' and kind = 'kick' and key = ?", JSON.stringify({ ...JSON.parse(stale.data), held: Date.now() - DAY - MINUTE }), missed.id);
  rig.exec("update core_problems set at = ? where module = 'verification' and purpose = 'kicks'", Date.now() - HOUR - MINUTE);
  rig.refusals.delete("kick");
  const expired = [await fire(rig, "verification", "kick", missed.id), ...await drain(rig)];
  assert.deepEqual(kicks(expired), []); assert.ok(expired.flatMap(r => r.logs).some(l => l.includes("given up after a day")));
  assert.equal(timers().some(t => t.key === missed.id), false);

  assert.deepEqual(kicks([await fire(rig, "verification", "kick", late.id), ...await drain(rig)]), [late.id]);
  assert.equal((await read(rig, "overview")).problems, undefined);
  assert.deepEqual(rig.query("select user_id from verification_events where kind = 'kick'"), [{ user_id: late.id }]);
});

test("each Settings part saves as /settings saves it; replaying its shown fields changes nothing; General notifies the other module and verification once", options, async () => {
  const build = { game: true, channels: true, kicks: true, modules: ["roblox"],
    edit(files: Record<string, string>, modules: string[]) {
      modules.push("observer");
      files["lib/observer/index.ts"] = `import { defineModule } from "../core/index.ts";
        export default defineModule({ id: "observer", title: "Observer", settingsChanged(guild, keys, ctx, core) { core.log("observer saw " + keys.join(",")); } });`;
      const path = "lib/verification/setup.ts";
      const signature = "export async function settingsChanged(guild: string, changed: readonly string[], ctx: Ctx, core: VerificationCore): Promise<void> {";
      assert.ok(files[path]!.includes(signature));
      files[path] = files[path]!.replace(signature, signature + '\n  core.log("verification saw " + changed.join(","));');
    } };
  const left = await ready(build), right = await ready(build);
  // The same pickers, text inputs and switches as the forms. Include every shown value when saving a part.
  const parts: Record<string, string[]> = {
    check: ["challenge", "question", "goodAnswer", "verification_newAccounts", "checkNames", "agreeRules"],
    rules: ["rules", "verification_rulesChannel"], staff: ["review", "verification_staffYounger", "verification_staffChannel", "verification_staffRoles", "verification_logChannel"],
    roles: ["verification_verifiedRole", "verification_alsoGive", "verification_unverifiedRole"], panel: ["panelMessage"],
    arrival: ["verification_sendTo", "beforeSetup"], raid: ["raidAt", "raidMode", "verification_raidLasts"], roblox: ["robloxRequired"],
    minecraft: ["minecraftRequired", "minecraftOnePer", "minecraftNames"], kicks: ["verification_removeAfter", "removeMisses"], channels: ["hideVerify"],
  };
  async function fields(rig: TemplateRig, part: string) {
    const values = (await read(rig, "overview")).settings;
    return Object.fromEntries(parts[part]!.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));
  }
  const stored = (rig: TemplateRig) => Object.fromEntries(rig.query<{ module: string; value: string }>(
    "select module,value from core_settings where module in ('core','verification')").map(r => [r.module, JSON.parse(r.value)]));
  type Change = [part: string, field: string, value: string | boolean | number | string[], click: "ask" | "set" | "flip", label: string, typed?: string];
  const changes: Change[] = [
    ["check", "question", "Which workshop are you joining?", "ask", "Question"],
    ["rules", "rules", `Meet in <#${VERIFY}>.`, "ask", "Rules"],
    ["staff", "verification_staffRoles", [moderator], "set", "Staff roles"],
    ["roles", "verification_alsoGive", [IDS.roleB], "set", "Also give"],
    ["panel", "panelMessage", "Meet the builders of {server}.", "ask", "Panel message"],
    ["arrival", "beforeSetup", true, "flip", "Members from before setup skip it"],
    ["raid", "raidAt", 22, "ask", "Raid mode at"],
    ["roblox", "robloxRequired", false, "flip", "Linking a Roblox account is required"],
    ["minecraft", "minecraftNames", "staff", "set", "Minecraft names"],
    ["kicks", "verification_removeAfter", 2 * HOUR, "ask", "Remove people who haven't verified after", "2h"],
    ["channels", "hideVerify", false, "flip", "Hide the verify channel after"],
  ];
  for (const [part, field, value, click, label, typed] of changes) {
    const key = field.replace(/^verification_/, ""), module = key === "staffRoles" ? "core" : "verification";
    const byCard = await left.click(`core:s:${click}:${module}:${key}`, click === "ask" ? {
      modal: typeof value === "string" ? "core-text" : "core-value", fields: { value: typed ?? String(value) },
    } : click === "set" ? { values: Array.isArray(value) ? value : [String(value)] } : {});
    ok(byCard);
    const changed = await settings(right, part, { ...await fields(right, part), [field]: value });
    done(changed, `Saved ${label}.`);
    assert.deepEqual(stored(right), stored(left), part);
    assert.deepEqual(stored(right)[module][key], value);
    if (part === "staff") {
      assert.equal(changed.logs.filter(s => s.includes("observer saw core.staffRoles")).length, 1);
      assert.equal(changed.logs.filter(s => s.includes("verification saw core.staffRoles")).length, 1);
    }
    if (part === "panel") {
      assert.deepEqual(calls(changed, "edit").map(c => c.args.slice(0, 2)), [[VERIFY, server(right)!.panel_message]]);
      assert.ok(textOf(calls(changed, "edit")[0]!.args[2]).includes("Meet the builders of Test server."));
      const preview = await read(right, "overview", { part: "panel", panelMessage: "Hello from {server}!" });
      assert.ok(textOf(preview.panel).includes("Hello from Test server!"));
    }
    const shown = await fields(right, part);
    if (part === "rules") assert.equal(shown.rules, "Meet in someone.");
    const again = await settings(right, part, shown);
    done(again, "Nothing changed.");
    assert.deepEqual(calls(again, "edit"), []);
    assert.deepEqual(again.logs.filter(s => s.includes("verification saw") || s.includes("observer saw")), []);
    assert.deepEqual(stored(right), stored(left), "the mention stays in the stored rules");
  }
  done(await settings(right, "raid", { raidAt: 11, raidMode: "pause" }), "Saved Raid mode at and When raid mode is on.");
});

test("invalid settings, hidden parts, and unsafe Verified and Also give roles are refused in full before saving anything", options, async () => {
  const rig = await ready();
  async function no(r: TemplateRig, part: string, args: Args, words: string) {
    const before = state(r); refused(await settings(r, part, args), words); assert.deepEqual(state(r), before);
  }
  await no(rig, "retired_section", {}, reload);
  await no(rig, "raid", { raidAt: -1, raidMode: "pause" }, "Raid mode at: a whole number from 0 to 100.");
  await no(rig, "check", { challenge: "unknown" }, "Challenge: one of emoji, button, question.");
  await no(rig, "staff", { verification_staffRoles: ["gone"], review: "never" }, "Those staff roles couldn't be saved. Reload the page and pick them again.");
  const hidden = "This setting isn't used in this bot. Reload the page.";
  for (const part of ["roblox", "minecraft", "kicks", "channels"]) await no(rig, part, {}, hidden);
  await no(await start({ modules: ["welcome"] }), "rules", {}, hidden);
  const unsafe = PREVIEW_ROLES.find(r => r.id === moderator)!;
  const old = { managed: unsafe.managed, permissions: [...unsafe.permissions] };
  try {
    for (const why of ["staff", "managed", "administrator", "ban", "manageServer"] as const) {
      unsafe.managed = why === "managed";
      unsafe.permissions.splice(0, unsafe.permissions.length, ...(["staff", "managed"].includes(why) ? [] : [why as "administrator" | "ban" | "manageServer"]));
      general(rig, { staffRoles: why === "staff" ? [unsafe.id] : [] });
      const words = why === "staff" ? "The Moderator role is a staff role here. Choose a role that only opens the server."
        : why === "managed" ? "The Moderator role is managed by an integration, so nobody can give it. Choose another role."
        : "The Moderator role can manage the server or ban people. People who pass would get that too. Choose a role that only opens the server.";
      for (const field of ["verification_verifiedRole", "verification_alsoGive"]) {
        await no(rig, "roles", { [field]: field.endsWith("alsoGive") ? [unsafe.id] : unsafe.id, verification_unverifiedRole: IDS.roleC }, words);
      }
    }
  } finally { unsafe.managed = old.managed; unsafe.permissions.splice(0, unsafe.permissions.length, ...old.permissions); }
});

test("the action still checks staff and timeout after the page's own permission gate", options, async () => {
  const rig = await ready(), who = account(100, "Joss");
  // In preview camel admits the simulated manager. The staff action still checks the presser.
  const args = { action: "reset", member: cy.id };
  putMember(rig, cy, { status: "denied" });
  const preview = () => rig.page("method", "verification_act", args, { rights: "manager", user: who, preview: true });
  const before = state(rig);
  refused(await preview(), "Only verification staff can do that. Staff are people with a staff role or a moderator permission here.");
  assert.deepEqual(state(rig), before);
  general(rig, { staffRoles: [IDS.roleA] }); rig.roles.set(who.id, new Set([IDS.roleA]));
  TIMED_OUT.set(who.id, Date.now() + HOUR);
  try {
    const timed = state(rig);
    refused(await preview(), "You're timed out in this server, so you can't do that until it ends.");
    assert.deepEqual(state(rig), timed);
  } finally { TIMED_OUT.delete(who.id); }
});

test("every refusal and completion returned by act and settings fits a plain sentence on the page", options, () => {
  for (const words of outcomes) {
    assert.ok(words.length <= 200, words);
    assert.match(words, /\.$/);
    assert.doesNotMatch(words, /<[@#]|<t:|<\/|\d{15,}|\*\*|__|~~|`|\|\||[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u);
  }
});
