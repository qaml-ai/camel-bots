// Press a Discord card in one server and the corresponding dashboard button in an identical server.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { CAMEL_APP_RULES, camelRuleMessage } from "../src/discord/camel-app-rules.ts";
import { PREVIEW_ROLES, RecordingDiscordHost } from "../src/app/preview.ts";
import type { CommandPermission } from "../src/types.ts";
import { DENY_ALL_REASON, PAGE, TEXT } from "../templates/lib/verification/config.ts";
import { raidKeep } from "../templates/lib/verification/staff.ts";
import { IDS, components, lastMessage, textOf, type PagePerson, type Person, type Run, type TemplateRig } from "./template-harness.ts";
import { checkRunsAndClose, A, B, DAY, HOUR, MINUTE, JOINED, TIMED_OUT, LOGS, STAFF, VERIFY, account, ada, answer, askDenyAll, bo, calls, configure, cy,
  denyAllYes, denyCard, drain, fire, general, member, method, ok, options, press, putMember, read, server, setUp, shown, start, tap, type Args } from "./templates-verification-rig.ts";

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
const queuedJobs = (rig: TemplateRig) => jobs(rig).map(j => [j.kind, JSON.parse(j.data)]);
const kickEvents = (rig: TemplateRig, id: string) => rig.query("select user_id from verification_events where guild_id = ? and kind = 'kick' and user_id = ?", A, id);
const kickTimers = (rig: TemplateRig) => rig.query<{ key: string; data: string }>("select key,data from core_timers where guild = ? and module = 'verification' and kind = 'kick'", A);
const posts = (run: Run, channel: string) => run.actions.flatMap(a => a.type === "send" && a.channel === channel ? [textOf(a.message)] : []);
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
    ["approve", approved, false], ["deny", denied, false],
    ["verify", "Verified. They have the Verified role now.", false], ["remove", "Their verification is removed. They verify again from the start.", false],
    ["reset", "Reset. Their misses, breaks and any denial are cleared.", false], ["unlink", "Their Minecraft name is unlinked.", false],
    ["deny", "Turned away and removed from the server.", true],
  ] as const).entries()) {
    const p = account(90 + i, `Fern ${i}`), reason = "Please read the welcome post";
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
      assert.deepEqual(calls(byPage, "send").map(c => c.args[0]).sort(), (remove ? [LOGS, LOGS] : [LOGS, VERIFY]).sort());
      const mention = `<@${p.id}>`;
      const ping = action === "approve" ? TEXT.pingLetIn(mention) : TEXT.pingLooked(mention);
      for (const run of [byPage, byCard]) assert.deepEqual(posts(run, VERIFY), remove ? [] : [ping]);
      assert.equal(member(right, p.id)!.status, action === "approve" ? "verified" : "denied");
      if (action === "deny") assert.equal(member(right, p.id)!.deny_reason, reason);
    }
    if (action === "approve" || action === "verify") assert.equal(right.roles.get(p.id)?.has(role), true);
    if (action === "remove") {
      assert.ok(answer(byCard).split("\n").includes(`> ${TEXT.removedNow(`<@${p.id}>`)}`));
      assert.equal(right.roles.get(p.id)?.has(role), false);
    }
    if (action === "reset") assert.deepEqual([member(right, p.id)!.break_until, member(right, p.id)!.deny_reason, right.query("select at from verification_events where user_id = ? and kind = 'miss'", p.id)], [0, null, []]);
    if (action === "unlink") assert.deepEqual(right.query("select * from verification_links where user_id = ?", p.id), []);
    if (remove) {
      assert.equal(words, PAGE.done.deniedRemoved);
      assert.deepEqual(byCard.actions.filter(a => a.type === "reply"), []);
      for (const [rig, run] of [[left, byCard], [right, byPage]] as const) {
        assert.deepEqual(calls(run, "kick").map(c => c.args), [[A, p.id, { reason }]]);
        assert.deepEqual(kickEvents(rig, p.id), [{ user_id: p.id }]);
        assert.deepEqual(jobs(rig), []);
        assert.deepEqual(kickTimers(rig), []);
        assert.deepEqual(posts(run, LOGS), [TEXT.log.denied(`<@${bo.id}>`, `<@${p.id}>`, reason), TEXT.log.removed(`<@${p.id}>`, reason)]);
      }
    }
  }
});

test("Deny all keeps the original cutoff but uses the raid reason if staff start raid mode before confirming", options, async () => {
  const left = await ready({ kicks: true }), right = await ready({ kicks: true });
  const early = [account(35, "Sage"), account(40, "Tess")], late = account(50, "Rory");
  for (const rig of [left, right]) for (const user of early) await waitForStaff(rig, user);
  const ask = await askDenyAll(left), yes = denyAllYes(ask);
  const cutoff = Number(yes.split(":").at(-1)), before = (await read(right, "overview")).newest_wait_at;
  for (const rig of [left, right]) {
    await waitForStaff(rig, late);
    rig.exec("update verification_members set at = ? where user_id = ?", Math.max(cutoff, before) + 100, late.id);
    ok(await act(rig, "raid_on", { verification_raidFor: HOUR }));
  }
  const card = await left.click(yes, { messageId: shown(left, ask) }), page = await act(right, "deny_all", { before });
  ok(card); done(page, "Turned away 2. 1 person who started waiting since is still waiting.");
  assert.deepEqual(effects(left, card), effects(right, page));
  for (const rig of [left, right]) {
    for (const p of early) assert.equal(member(rig, p.id)!.deny_reason, DENY_ALL_REASON.raid);
    assert.deepEqual(jobs(rig).map(j => [j.kind, JSON.parse(j.data).user]).sort(), early.map(p => ["card", p.id]).sort());
    const drained = await drain(rig);
    const edits = drained.flatMap(r => calls(r, "edit"));
    assert.deepEqual([rig === left ? card : page, ...drained].flatMap(r => calls(r, "kick")), []);
    assert.deepEqual(kickTimers(rig), []);
    assert.deepEqual(rig.query("select user_id from verification_events where guild_id = ? and kind = 'kick'", A), []);
    assert.deepEqual(edits.map(c => c.args[1]).sort(), early.map(p => member(rig, p.id)!.review_message).sort());
    assert.deepEqual((await read(rig, "people", { view: "waiting" })).rows.map((r: Args) => r.id), [late.id]);
    assert.match(answer(await rig.command("verify pending")), new RegExp(`Waiting for staff \\(1\\)[\\s\\S]*${late.id}`));
  }
});

for (const mode of ["calm", "raid"] as const) {
  test(`Deny all gives the same ${mode} reason on the page, the staff cards and the member's next press`, options, async () => {
    const left = await ready(), right = await ready(), reason = DENY_ALL_REASON[mode];
    const waiting = [account(45, "Sage"), account(50, "Tess")];
    for (const rig of [left, right]) {
      for (const p of waiting) await waitForStaff(rig, p);
      if (mode === "raid") {
        const on = await act(rig, "raid_on", { verification_raidFor: HOUR });
        ok(on);
        assert.ok(components(lastMessage(on)).some(c => c.customId === "verification:raid:deny" && c.label === TEXT.denyWaiting));
      }
    }
    const ask = await askDenyAll(left), words = `Deny all 2? They'll be told “${reason}”`;
    assert.ok(answer(ask).split("\n").includes(words));
    if (mode === "raid") {
      const alert = server(left)!.alert_message;
      assert.ok(alert);
      const raidAsk = await left.click("verification:raid:deny", { channel: STAFF, messageId: alert });
      ok(raidAsk);
      assert.ok(answer(raidAsk).split("\n").includes(words));
      denyAllYes(raidAsk);
    }
    const overview = await read(right, "overview");
    assert.equal(overview.deny_all_line, `They'll be told “${reason}” Anyone who starts waiting after you opened this keeps waiting.`);
    const card = await left.click(denyAllYes(ask), { messageId: shown(left, ask) });
    ok(card);
    assert.equal(answer(card), "Turned away 2.");
    done(await act(right, "deny_all", { before: overview.newest_wait_at }), "Turned away 2.");
    for (const rig of [left, right]) {
      for (const p of waiting) {
        const row = member(rig, p.id)!;
        assert.deepEqual([row.status, row.deny_reason], ["denied", reason]);
      }
      const next = await press(rig, waiting[0]!);
      ok(next);
      assert.equal(answer(next), TEXT.turnedAway(reason));
    }
  });
}

test("quoted reasons and answers use one sentence stop on the cards", options, async () => {
  const reason = "Please read the rules first.";
  const texts = (value: string) => [
    TEXT.saidNo("Ada", "today", value), TEXT.recordTurnedAway("Ada", value),
    TEXT.reviewAnswer("What brings you here?", value), TEXT.log.question("Kai", value), TEXT.log.denied("Ada", "Kai", value),
  ];
  for (const value of [reason, "ok"]) {
    const ending = value === reason ? `“${reason}”` : "“ok”.";
    assert.equal(TEXT.turnedAway(value), `Staff couldn't let you in. They said ${ending} If you think this is a mistake, ask a staff member.`);
    for (const words of texts(value)) {
      assert.ok(words.endsWith(ending), words);
      assert.doesNotMatch(words, /\.”\./u);
    }
  }
  const rig = await ready(), user = account(400, "Kai");
  const review = await waitForStaff(rig, user);
  const denial = await denyCard(rig, user.id, reason, false, ada, review);
  const lookup = await rig.command("verify lookup", { member: user.id });
  const next = await press(rig, user);
  for (const run of [denial, lookup, next]) {
    ok(run);
    const words = run.actions.flatMap(a => "message" in a ? [textOf(a.message)] : []).join("\n");
    assert.ok(words.includes(`“${reason}”`), words);
    assert.doesNotMatch(words, /\.”\./u);
  }
  rig.exec("update verification_members set at = ? where guild_id = ? and user_id = ?", Date.now() - 20_000, A, user.id);
  assert.equal((await read(rig, "person", { member: user.id })).status_line, PAGE.status.denied("you", "just now"));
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

test("Keep it on for 2 hours after raid mode ended between the look and the press says it's off on both surfaces and starts nothing", async () => {
  // The alert and the page look at raid mode before raidKeep reads it again, so it can end in between: raidKeep's own
  // read finds none here (the one function both surfaces call).
  let started = 0;
  const core = { staffRoles: async () => [], isStaff: async () => true, member: async () => null,
    raid: { get: async () => null, start: async () => { started++; } } } as unknown as Parameters<typeof raidKeep>[1];
  const result = await raidKeep({} as Parameters<typeof raidKeep>[0], core, A, { id: ada.id, name: ada.name });
  assert.deepEqual(result, { ok: false, why: "nothing", text: TEXT.raidIsOff, page: PAGE.refusal.raidOff });
  assert.equal(started, 0);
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

test("approval refuses a member who left on both surfaces, and explains a role queued and a role refused; verify now also reports the role failure", options, async () => {
  const rig = await ready();
  // Someone who left isn't let in for when they come back (security ruling 27): both surfaces refuse, nothing changes,
  // and they stay waiting, so Deny can still record a decision.
  const away = account(90, "Em"); await waitForStaff(rig, away);
  JOINED.set(away.id, null);
  try {
    const before = state(rig), byCard = await card(rig, "approve", away);
    ok(byCard); assert.equal(answer(byCard), TEXT.notInServer);
    refused(await act(rig, "approve", { member: away.id }), PAGE.refusal.notIn);
    assert.deepEqual(state(rig), before);
    assert.deepEqual([calls(byCard, "addRole"), calls(byCard, "send"), member(rig, away.id)!.status], [[], [], "pending"]);
    done(await act(rig, "deny", { member: away.id }), denied);
  } finally { JOINED.delete(away.id); }
  for (const [failure, words] of [
    ["Missing Permissions", "Approved, but the bot couldn't give the Verified role. In Server Settings > Roles, drag the bot's role above it."],
    ["slow down", "Approved. Their roles are on the way, which can take a minute or two."],
  ]) {
    const p = account(90, "Em"); await waitForStaff(rig, p);
    rig.refuseRoles.set(role, failure);
    done(await act(rig, "approve", { member: p.id }), words);
    rig.refuseRoles.clear();
  }
  await drain(rig);
  rig.refuseRoles.set(role, "Missing Permissions");
  done(await act(rig, "verify", { member: cy.id }), "The bot couldn't give the Verified role. In Server Settings > Roles, drag the bot's role above it.");
});

test("Remove verification reports when the roles are queued or Discord refuses to take the Verified role", options, async () => {
  const rig = await ready();
  const first = account(80, "Tess"), target = account(90, "Fran");
  rig.roles.set(target.id, new Set([role]));
  putMember(rig, target, { status: "verified" });

  // A previous grant is still waiting when staff ask to take Fran's role.
  await waitForStaff(rig, first);
  rig.refuseRoles.set(role, "slow down");
  done(await act(rig, "approve", { member: first.id }), PAGE.done.queued);
  rig.refuseRoles.delete(role);
  const queued = await act(rig, "remove", { member: target.id });
  done(queued, PAGE.done.removedQueued);
  assert.equal(member(rig, target.id)!.status, "removed");
  assert.deepEqual(calls(queued, "removeRole"), []);
  assert.equal(rig.roles.get(target.id)?.has(role), true);
  assert.deepEqual(queuedJobs(rig), [
    ["role", { user: first.id, add: [role], take: [] }], ["role", { user: target.id, add: [], take: [role] }],
  ]);
  await drain(rig);
  assert.equal(rig.roles.get(target.id)?.has(role), false);

  rig.refusals.set(`removeRole:${role}`, "Missing Permissions");
  for (const surface of ["card", "page"]) {
    const p = account(85, "Val");
    rig.roles.set(p.id, new Set([role]));
    putMember(rig, p, { status: "verified" });
    const run = surface === "card" ? await card(rig, "remove", p) : await act(rig, "remove", { member: p.id });
    if (surface === "card") {
      ok(run);
      assert.ok(answer(run).split("\n").includes(`> ${TEXT.removedRefused(`<@${p.id}>`)}`), answer(run));
    } else done(run, PAGE.done.removedRefused);
    assert.deepEqual(calls(run, "removeRole").map(c => c.args.slice(0, 3)), [[A, p.id, role]]);
    assert.equal(member(rig, p.id)!.status, "removed");
    assert.equal(rig.roles.get(p.id)?.has(role), true);
    assert.deepEqual(jobs(rig), []);
  }
});

test("Camel's app can stop removal on either surface after the denial stands", options, async () => {
  const left = await ready({ kicks: true }), right = await ready({ kicks: true });
  const target = account(80, "Mar"), mention = `<@${target.id}>`, reason = "Read the welcome post";
  const { kickBanPerHour: hour, kickBanPerDay: day } = CAMEL_APP_RULES;
  // Verification's own words for the limit (kicks.ts' kickLimitWords, TEXT.kickLimit), not core's kickBanLimit.
  const used = `This bot has used its kicks and bans for now. Bots on Camel's app can do ${hour} an hour and ${day} a day. Staff can kick them by hand, or move the bot to its own app.`;
  for (const rig of [left, right]) {
    await waitForStaff(rig, target);
    rig.refusals.set("kick", camelRuleMessage.camel_app_kick_ban);
  }
  const byCard = await card(left, "deny", target, ada, reason, true);
  const byPage = await act(right, "deny", { member: target.id, reason, remove: true });
  ok(byCard);
  done(byPage, PAGE.done.deniedNotRemoved(used));
  assert.deepEqual(byCard.actions.flatMap(a => a.type === "reply" ? [[textOf(a.message), a.message.ephemeral]] : []), [[TEXT.deniedNotRemoved(used), true]]);
  assert.equal(answer(byCard), `Turned away, but not removed from the server. ${used}`);
  // The page's toast is the card's sentence a little shorter, so it stays under 200 characters.
  assert.equal((byPage.outcome.result as { done: string }).done, `Turned away, but not removed. ${used}`);
  assert.deepEqual(effects(left, byCard), effects(right, byPage));
  for (const [rig, run] of [[left, byCard], [right, byPage]] as const) {
    const row = member(rig, target.id)!;
    assert.deepEqual([row.status, row.by, row.deny_reason], ["denied", ada.id, reason]);
    const edits = calls(run, "edit");
    assert.deepEqual(edits.map(c => c.args.slice(0, 2)), [[STAFF, row.review_message]]);
    assert.deepEqual(components(edits[0]!.args[2]), []);
    assert.ok(textOf(edits[0]!.args[2]).includes(TEXT.saidNo(`<@${ada.id}>`, `<t:${Math.floor(row.at / 1000)}:R>`, reason)));
    assert.deepEqual(posts(run, VERIFY), [TEXT.pingLooked(mention)]);
    assert.deepEqual(posts(run, LOGS), [TEXT.log.denied(`<@${ada.id}>`, mention, reason), TEXT.log.notRemoved(mention, used)]);
    assert.deepEqual(calls(run, "kick").map(c => c.args), [[A, target.id, { reason }]]);
    assert.deepEqual(run.actions.filter(a => a.type === "discord" && a.note.startsWith("Kicked ")), []);
    assert.deepEqual(kickEvents(rig, target.id), []);
    assert.deepEqual(jobs(rig), []);
    assert.deepEqual(kickTimers(rig), []);
  }
});

function fillKickWindow(rig: TemplateRig) {
  for (let i = 0; i < 20; i++) {
    rig.exec("insert into verification_events (guild_id,user_id,kind,at) values (?,?,'kick',?)",
      A, String(310000000000000000n + BigInt(i)), Date.now() - MINUTE - i);
  }
}
function expireKickWindow(rig: TemplateRig) {
  rig.exec("update verification_events set at = at - ? where guild_id = ? and kind = 'kick'", 10 * MINUTE, A);
}

async function denyAndRemove(rig: TemplateRig, surface: "page" | "card", target: Person, reason: string, pageWords: string) {
  if (surface === "page") {
    const run = await act(rig, "deny", { member: target.id, reason, remove: true });
    done(run, pageWords);
    return run;
  }
  const run = await card(rig, "deny", target, ada, reason, true);
  ok(run);
  return run;
}

for (const surface of ["card", "page"] as const) {
  test(`Deny on the ${surface} pings when removal has to wait, then kicks once if still denied`, options, async () => {
    const rig = await ready({ kicks: true }), reason = "Read the welcome post";
    assert.equal(PAGE.done.deniedQueued, "Turned away. They're being removed from the server too.");
    for (const cause of ["20 kicks in ten minutes", "a Discord error"]) {
      const target = account(90, "Moss"), full = cause === "20 kicks in ten minutes";
      await waitForStaff(rig, target);
      if (full) fillKickWindow(rig);
      else rig.refusals.set("kick", "Missing Permissions");
      const run = await denyAndRemove(rig, surface, target, reason, PAGE.done.deniedQueued);
      assert.deepEqual(posts(run, VERIFY), [TEXT.pingLooked(`<@${target.id}>`)]);
      assert.equal(member(rig, target.id)!.status, "denied");
      assert.deepEqual(calls(run, "kick").map(c => c.args), full ? [] : [[A, target.id, { reason }]]);
      assert.deepEqual(kickEvents(rig, target.id), []);
      if (full) {
        assert.deepEqual(jobs(rig), []);
        assert.deepEqual(kickTimers(rig).map(t => [t.key, JSON.parse(t.data)]), [[target.id, { reason, denied: true }]]);
        expireKickWindow(rig);
        await fire(rig, "verification", "kick", target.id);
      } else {
        assert.deepEqual(kickTimers(rig), []);
        rig.refusals.delete("kick");
      }
      assert.deepEqual(queuedJobs(rig), [["kick", { user: target.id, reason, denied: true }]]);
      assert.deepEqual((await drain(rig)).flatMap(r => calls(r, "kick")).map(c => c.args), [[A, target.id, { reason }]]);
      assert.deepEqual(kickEvents(rig, target.id), [{ user_id: target.id }]);
    }
  });

  test(`Deny on the ${surface} still pings when the person left, gained Verified or became staff since review`, options, async () => {
    const rig = await ready({ kicks: true });
    general(rig, { staffRoles: [moderator] });
    for (const change of ["left", "verified", "staff"]) {
      const target = account(95, "Ash");
      await waitForStaff(rig, target);
      if (change === "left") rig.inServer.set(`${A}:${target.id}`, null);
      else rig.roles.set(target.id, new Set([change === "verified" ? role : moderator]));
      const run = await denyAndRemove(rig, surface, target, "", PAGE.done.denied);
      assert.deepEqual(posts(run, VERIFY), [TEXT.pingLooked(`<@${target.id}>`)]);
      assert.equal(member(rig, target.id)!.status, "denied");
      assert.deepEqual(calls(run, "kick"), []);
      assert.deepEqual(kickEvents(rig, target.id), []);
      assert.deepEqual(jobs(rig), []);
      assert.deepEqual(kickTimers(rig), []);
    }
  });
}

test("a Deny job delayed again at the kick limit skips people staff have since reset or approved", options, async () => {
  const rig = await ready({ kicks: true }), reason = "Read the welcome post";
  for (const decision of ["reset", "approve"]) {
    const target = account(85, "Robin");
    await waitForStaff(rig, target);
    rig.refusals.set("kick", "Missing Permissions");
    await denyAndRemove(rig, "page", target, reason, PAGE.done.deniedQueued);
    rig.refusals.delete("kick");
    fillKickWindow(rig);
    assert.deepEqual((await drain(rig)).flatMap(r => calls(r, "kick")), []);
    assert.deepEqual(kickTimers(rig).map(t => [t.key, JSON.parse(t.data)]), [[target.id, { reason, denied: true }]]);
    expireKickWindow(rig);
    await fire(rig, "verification", "kick", target.id);

    done(await act(rig, "reset", { member: target.id }), PAGE.done.reset);
    if (decision === "approve") {
      await waitForStaff(rig, target);
      // Robin is away: staff can't approve them now, but an accepted application lets them in for when they're back
      // (status approved). They return before the job, without the Verified role.
      rig.inServer.set(`${A}:${target.id}`, null);
      refused(await act(rig, "approve", { member: target.id }), PAGE.refusal.notIn);
      rig.inServer.delete(`${A}:${target.id}`);
      rig.exec("update verification_members set status = 'approved', via = 'application', at = ? where guild_id = ? and user_id = ?", Date.now(), A, target.id);
    }
    assert.equal(member(rig, target.id)!.status, decision === "approve" ? "approved" : "started");
    assert.ok(!rig.roles.get(target.id)?.has(role));
    assert.deepEqual(queuedJobs(rig), [["kick", { user: target.id, reason, denied: true }]]);
    assert.deepEqual((await drain(rig)).flatMap(r => calls(r, "kick")), []);
    assert.deepEqual(kickEvents(rig, target.id), []);
    assert.deepEqual(jobs(rig), []);
    assert.deepEqual(kickTimers(rig), []);
  }
});

test("removals after the verification wait or six misses still kick without any denial", options, async () => {
  const rig = await ready({ kicks: true });
  configure(rig, { challenge: "emoji", removeAfter: DAY, removeMisses: true });
  const late = account(80, "Lou"), missed = account(85, "Kit");
  const lateReason = TEXT.kickNoVerify("a day");
  fillKickWindow(rig);
  ok(await rig.member("join", { user: late }));
  await fire(rig, "verification", "remove", late.id);
  assert.deepEqual(kickTimers(rig).map(t => [t.key, JSON.parse(t.data)]), [[late.id, { reason: lateReason }]]);
  expireKickWindow(rig);
  await fire(rig, "verification", "kick", late.id);
  const check = await press(rig, missed);
  ok(check);
  // One clock for the five, so two inserts in one millisecond can't share a key.
  const base = Date.now() - HOUR;
  for (let i = 1; i <= 5; i++) {
    rig.exec("insert into verification_events (guild_id,user_id,kind,at) values (?,?,'miss',?)", A, missed.id, base - i);
  }
  ok(await tap(rig, missed, check, { wrong: true }));
  const kicks = [{ user: late.id, reason: lateReason }, { user: missed.id, reason: TEXT.kickMisses }];
  assert.deepEqual(queuedJobs(rig), kicks.map(data => ["kick", data]));
  assert.deepEqual((await drain(rig)).flatMap(r => calls(r, "kick")).map(c => c.args), kicks.map(({ user, reason }) => [A, user, { reason }]));
});

// The pickers offer real roles and channels from this server. checkSettingIn reads the same lists on save.
const managedRole = "900000000000000076", otherServerRole = "900000000000000077";
function settingsPickers(t: TestContext, workshopPermissions: CommandPermission[] = []) {
  const host = RecordingDiscordHost.prototype, { listRoles, listChannels } = host;
  t.mock.method(host, "listRoles", async function (this: RecordingDiscordHost, guild: string) {
    const roles = await listRoles.call(this, guild);
    const memberRole = roles.find(r => r.id === role)!;
    if (guild === B) return [...roles, { ...memberRole, id: otherServerRole, name: "Elsewhere" }];
    if (guild !== A) return roles;
    return [...roles, { ...memberRole, id: IDS.roleB, name: "Workshop", permissions: workshopPermissions }, { ...memberRole, id: IDS.roleC, name: "New arrival" },
      { ...memberRole, id: managedRole, name: "Integration", managed: true }];
  });
  t.mock.method(host, "listChannels", async function (this: RecordingDiscordHost, guild: string | null) {
    const channels = await listChannels.call(this, guild);
    if (guild !== A) return channels;
    const picked = [[STAFF, "verification-staff"], [LOGS, "verification-log"]] as const;
    return [...channels, ...picked.filter(([id]) => !channels.some(c => c.id === id)).map(([id, name]) => ({
      id, guild, name, type: "text" as const, category: null, topic: null, slowmode: 0, nsfw: false, position: 0, overwrites: [],
    }))];
  });
}

const staffFields = ["review", "verification_staffYounger", "verification_staffChannel", "verification_staffRoles", "verification_logChannel"];
const roleFields = ["verification_verifiedRole", "verification_alsoGive", "verification_unverifiedRole"];
async function shownFields(rig: TemplateRig, fields: string[]) {
  const values = (await read(rig, "overview")).settings;
  return Object.fromEntries(fields.filter(key => Object.hasOwn(values, key)).map(key => [key, values[key]]));
}

test("each Settings part saves as /settings saves it; replaying its shown fields changes nothing; General notifies the other module and verification once", options, async t => {
  settingsPickers(t);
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
    rules: ["rules", "verification_rulesChannel"], staff: staffFields,
    roles: roleFields, panel: ["panelMessage"],
    arrival: ["verification_sendTo", "beforeSetup"], raid: ["raidAt", "raidMode", "verification_raidLasts"], roblox: ["robloxRequired"],
    minecraft: ["minecraftRequired", "minecraftOnePer", "minecraftNames"], kicks: ["verification_removeAfter", "removeMisses"], channels: ["hideVerify"],
  };
  const stored = (rig: TemplateRig) => Object.fromEntries(rig.query<{ module: string; value: string }>(
    "select module,value from core_settings where module in ('core','verification')").map(r => [r.module, JSON.parse(r.value)]));
  type Change = [part: string, field: string, value: string | boolean | number | string[], click: "ask" | "set" | "flip", label: string, typed?: string];
  const changes: Change[] = [
    ["check", "question", "Which workshop are you joining?", "ask", "Question"],
    ["check", "verification_newAccounts", DAY, "ask", "Ask the question to accounts under", "1d"],
    ["rules", "rules", `Meet in <#${VERIFY}>.`, "ask", "Rules"],
    ["staff", "verification_staffChannel", LOGS, "set", "Staff channel"],
    ["staff", "verification_staffYounger", DAY, "ask", "Staff let in accounts under", "1d"],
    ["staff", "verification_staffRoles", [moderator], "set", PAGE.staffRoles],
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
    const changed = await settings(right, part, { ...await shownFields(right, parts[part]!), [field]: value });
    done(changed, `Saved ${label}.`);
    assert.deepEqual(stored(right), stored(left), part);
    assert.deepEqual(stored(right)[module][key], value);
    if (key === "staffRoles") assert.deepEqual(changed.logs.filter(s => /(?:verification|observer) saw /.test(s)), [
      "info: [observer] observer saw core.staffRoles", "info: [verification] verification saw core.staffRoles",
    ]);
    if (part === "panel") {
      assert.deepEqual(calls(changed, "edit").map(c => c.args.slice(0, 2)), [[VERIFY, server(right)!.panel_message]]);
      assert.ok(textOf(calls(changed, "edit")[0]!.args[2]).includes("Meet the builders of Test server."));
      const preview = await read(right, "overview", { part: "panel", panelMessage: "Hello from {server}!" });
      assert.ok(textOf(preview.panel).includes("Hello from Test server!"));
    }
    const shown = await shownFields(right, parts[part]!);
    if (part === "rules") assert.equal(shown.rules, "Meet in someone.");
    const again = await settings(right, part, shown);
    done(again, "Nothing changed.");
    assert.deepEqual(calls(again, "edit"), []);
    assert.deepEqual(again.logs.filter(s => s.includes("verification saw") || s.includes("observer saw")), []);
    assert.deepEqual(stored(right), stored(left), "the mention stays in the stored rules");
  }
  const combined = await settings(right, "staff", { ...await shownFields(right, staffFields), review: "never", verification_staffRoles: [] });
  done(combined, PAGE.done.saved(["Staff review", PAGE.staffRoles]));
  assert.deepEqual(combined.logs.filter(s => /(?:verification|observer) saw /.test(s)), [
    "info: [observer] observer saw core.staffRoles", "info: [verification] verification saw review,core.staffRoles",
  ]);
  assert.deepEqual([stored(right).core.staffRoles, stored(right).verification.review], [[], "never"]);
  done(await settings(right, "raid", { raidAt: 11, raidMode: "pause" }), "Saved Raid mode at and When raid mode is on.");
});

async function settingsRefused(rig: TemplateRig, part: string, args: Args, words: string) {
  const before = state(rig);
  refused(await settings(rig, part, args), words);
  assert.deepEqual(state(rig), before);
}

test("invalid settings, hidden parts, and unsafe Verified, Also give and Unverified roles are refused before saving anything", options, async t => {
  settingsPickers(t);
  const rig = await ready();
  await settingsRefused(rig, "retired_section", {}, reload);
  await settingsRefused(rig, "raid", { raidAt: -1, raidMode: "pause" }, "Raid mode at takes a whole number from 0 to 100.");
  await settingsRefused(rig, "check", { challenge: "unknown" }, "Challenge takes one of emoji, button, question.");
  const hidden = "This setting isn't used in this bot. Reload the page.";
  for (const part of ["roblox", "minecraft", "kicks", "channels"]) await settingsRefused(rig, part, {}, hidden);
  await settingsRefused(await start({ modules: ["welcome"] }), "rules", {}, hidden);
  const unsafe = PREVIEW_ROLES.find(r => r.id === moderator)!;
  assert.equal(PAGE.refusal.role("powers", unsafe.name), TEXT.roleStaffPowers("The Moderator role"));
  const old = { managed: unsafe.managed, permissions: [...unsafe.permissions] };
  try {
    for (const why of ["managed", "administrator", "ban", "manageServer", "kick", "timeout", "manageMessages", "manageRoles", "manageChannels"] as const) {
      unsafe.managed = why === "managed";
      unsafe.permissions.splice(0, unsafe.permissions.length);
      if (why !== "managed") unsafe.permissions.push(why);
      const words = why === "managed" ? "The Moderator role is managed by an integration, so nobody can give it. Choose another role."
        : ["administrator", "ban", "manageServer"].includes(why) ? "The Moderator role can manage the server or ban people. People who pass would get that too. Choose a role that only opens the server."
        : PAGE.refusal.role("powers", unsafe.name);
      for (const field of ["verification_verifiedRole", "verification_alsoGive", "verification_unverifiedRole"]) {
        // Verification's own words come first; core's checkSettingIn (which refuses an integration's role too) is the backstop.
        await settingsRefused(rig, "roles", { verification_alsoGive: [IDS.roleB], verification_unverifiedRole: IDS.roleC,
          [field]: field === "verification_alsoGive" ? [IDS.roleB, unsafe.id] : unsafe.id }, words);
      }
    }
  } finally { unsafe.managed = old.managed; unsafe.permissions.splice(0, unsafe.permissions.length, ...old.permissions); }
});

test("the Staff part refuses foreign, everyone, managed and overlapping roles without saving any field", options, async t => {
  settingsPickers(t);
  const rig = await ready();
  configure(rig, { alsoGive: [IDS.roleB], unverifiedRole: IDS.roleC });
  general(rig, { staffRoles: [moderator] });
  const changes = { review: "never", verification_staffYounger: DAY, verification_staffChannel: LOGS, verification_logChannel: STAFF };
  for (const invalid of [otherServerRole, A, managedRole]) {
    await settingsRefused(rig, "staff", { ...changes, verification_staffRoles: [moderator, invalid] }, "Staff roles takes up to 25 roles of this server.");
  }
  // Even a valid change to General waits for the last field to pass its check.
  await settingsRefused(rig, "staff", { ...changes, verification_staffRoles: [], verification_logChannel: otherServerRole },
    "Log channel takes a channel of this server that the bot can see (text), or none.");
  for (const [key, id] of [["verifiedRole", role], ["alsoGive", IDS.roleB], ["unverifiedRole", IDS.roleC]] as const) {
    const roles = [moderator, id];
    const words = PAGE.refusal.staffGiven(TEXT.overlap[key]);
    general(rig, { staffRoles: [moderator] });
    await settingsRefused(rig, "staff", { ...changes, verification_staffRoles: roles }, words);
    general(rig, { staffRoles: roles });
    await settingsRefused(rig, "staff", await shownFields(rig, staffFields), words);
    await settingsRefused(rig, "staff", { ...changes, verification_staffRoles: roles }, words);
  }
});

test("the Roles part refuses a staff role in each picker on changed and unchanged saves", options, async t => {
  settingsPickers(t);
  const rig = await ready();
  general(rig, { staffRoles: [IDS.roleB] });
  const original = { verifiedRole: role, alsoGive: [], unverifiedRole: null };
  const changes = { verification_verifiedRole: IDS.roleC, verification_alsoGive: [role] };
  for (const key of ["verifiedRole", "alsoGive", "unverifiedRole"] as const) {
    const overlapping = key === "alsoGive" ? [role, IDS.roleB] : IDS.roleB;
    const sent = { ...changes, [`verification_${key}`]: overlapping }, words = PAGE.refusal.isStaff(TEXT.overlap[key]);
    configure(rig, original);
    await settingsRefused(rig, "roles", sent, words);
    configure(rig, { ...original, [key]: overlapping });
    await settingsRefused(rig, "roles", await shownFields(rig, roleFields), words);
    await settingsRefused(rig, "roles", sent, words);
  }
});

test("General's role picker raises and clears the overlap problem and Recheck reads the current roles", options, async () => {
  const rig = await ready(), which = TEXT.overlap.verifiedRole;
  const panel = await rig.command("settings");
  ok(panel);
  const messageId = shown(rig, panel), picker = "core:s:set:core:staffRoles", recheck = "core:s:recheck:verification:staff-roles";
  assert.ok(components(lastMessage(panel)).some(c => c.customId === picker));
  const save = async (id: string) => {
    const run = await rig.click(picker, { messageId, values: [id] });
    ok(run);
    assert.deepEqual((await read(rig, "overview")).settings.verification_staffRoles, [id]);
  };
  const check = async (overlaps: boolean) => {
    const stored = rig.query("select detail, at from core_problems where guild = ? and module = 'verification' and purpose = 'staff-roles'", A);
    const rows = (await read(rig, "overview")).problems ?? [];
    if (overlaps) {
      assert.deepEqual(stored.map(r => r.detail), [TEXT.staffOverlap(which)]);
      assert.ok(typeof stored[0]!.at === "number");
      assert.deepEqual(rows, [{ id: "staff-roles", text: PAGE.problemStaff(which), at: stored[0]!.at }]);
    } else {
      assert.deepEqual(stored, []);
      assert.deepEqual(rows, []);
    }
  };
  await save(role);
  await check(true);
  const problem = await rig.click("core:s:go", { messageId, values: ["verification"] });
  ok(problem);
  assert.ok(components(lastMessage(problem)).some(c => c.customId === recheck));
  const still = await rig.click(recheck, { messageId });
  ok(still);
  assert.ok(answer(still).split("\n").includes(`> ${TEXT.staffOverlap(which)}`));
  await check(true);
  const back = await rig.click("core:s:go", { messageId, values: ["core"] });
  ok(back);
  assert.ok(components(lastMessage(back)).some(c => c.customId === picker));
  await save(moderator);
  await check(false);

  // Leave a real problem on the card, then repair the underlying value without firing settingsChanged.
  await save(role);
  await check(true);
  const stale = await rig.click("core:s:go", { messageId, values: ["verification"] });
  ok(stale);
  assert.ok(components(lastMessage(stale)).some(c => c.customId === recheck));
  general(rig, { staffRoles: [moderator] });
  const fixed = await rig.click(recheck, { messageId });
  ok(fixed);
  assert.ok(answer(fixed).split("\n").includes(`> ${TEXT.recheckFixed}`));
  await check(false);
});

test("/settings clears an unsafe Unverified or Verified role and shows why on the settings card", options, async t => {
  settingsPickers(t, ["manageRoles"]);
  const rig = await ready();
  general(rig, { staffRoles: [moderator] });
  for (const [key, id, words] of [
    ["unverifiedRole", IDS.roleB, TEXT.roleStaffPowers(`<@&${IDS.roleB}>`)],
    ["unverifiedRole", moderator, TEXT.roleIsStaff(`<@&${moderator}>`)],
    ["verifiedRole", IDS.roleB, TEXT.roleStaffPowers(`<@&${IDS.roleB}>`)],
    ["verifiedRole", moderator, TEXT.roleIsStaff(`<@&${moderator}>`)],
  ] as const) {
    const run = await rig.click(`core:s:set:verification:${key}`, { values: [id] });
    ok(run);
    assert.ok(answer(run).includes(words), answer(run));
    const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'verification'", A);
    assert.equal(JSON.parse(row!.value)[key], null);
    assert.deepEqual(rig.query("select purpose from core_problems where guild = ? and module = 'verification' and purpose = 'staff-roles'", A), []);
  }
  const rechecked = await rig.click("core:s:recheck:verification:verified-role");
  ok(rechecked);
  assert.ok(answer(rechecked).includes(TEXT.recheckLater));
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

test("every refusal, completion and new explanatory line fits a plain sentence on the page", options, () => {
  const at = PAGE.missesAt;
  const lines = [PAGE.refusal.staffRoles, PAGE.stopped.role("setup"), PAGE.stopped.panel("setup"), PAGE.problemPanel("setup"),
    PAGE.removeHow(false), PAGE.removeHow(true), PAGE.missing.kick, PAGE.quietHint(10), PAGE.onBreak("9 minutes"),
    ...Object.values(TEXT.overlap).flatMap(which => [PAGE.problemStaff(which), PAGE.refusal.staffGiven(which), PAGE.refusal.isStaff(which)]),
    PAGE.raidStarted("just now", "Ada turned it on."), PAGE.status.waiting(null), PAGE.status.denied("you", "just now"),
    ...[at.emoji, at.question].flatMap(step => [1, 2, 3].flatMap(n => [PAGE.misses(n) + at.all(n, step), PAGE.misses(5) + at.last(n, step)])),
    PAGE.misses(2) + at.mixedAll(1, 1), PAGE.misses(5) + at.mixedLast(3, 1, 2), PAGE.misses(3) + at.unknown,
    ...Object.values(DENY_ALL_REASON).map(PAGE.denyAllLine)];
  for (const words of [...outcomes, ...lines]) {
    assert.ok(words.length <= 200, words);
    assert.match(words, /\.$/);
    assert.doesNotMatch(words, /<[@#]|<t:|<\/|\d{15,}|\*\*|__|~~|`|\|\||[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u);
  }
});
