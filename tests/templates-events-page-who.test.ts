// The page's security boundary: camel's access, fresh Discord permissions, channel visibility and server isolation.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { PAGE } from "../templates/lib/events/config.ts";
import { IDS, PAGE_PEOPLE, type TemplateRig } from "./template-harness.ts";
import { ADA, BO, CY, DEE, G, HERE, HOUR, MINUTE, OTHER, answered, atDoor, call, channelId, data, future, init, insertEvent, read, refused, rule, saveArgs, seed, signup, skip, start, state, type Args } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };
const HOST = ["manageServer", "manageMessages", "view", "send", "history"] as const;
const hostActions = (at: number): Array<[string, Args]> => [
  ["save", saveArgs(at)], ["save", saveArgs(at, { event: 1 })], ["cancel", { event: 1, what: "this" }],
  ...["ping", "answer", "resume", "repost"].map(action => ["host", { event: 1, action, message: "Bring snacks", events_member: BO.id, status: "going" }] as [string, Args]),
];
const adminReads: Array<[string, Args]> = [["overview", {}], ["people", { event: 1 }], ["preview", {}]];
function noWrites(rig: TemplateRig, before: string, reply: Awaited<ReturnType<typeof call>>, guild: string = G): void {
  assert.equal(state(rig, guild), before);
  assert.deepEqual(reply.run.actions, []);
  assert.ok(!reply.run.calls.some(c => ["send", "edit", "dm"].includes(c.method)), "no Discord writes attempted");
}
const channelReads = (reply: Awaited<ReturnType<typeof read>>) => reply.run.calls.filter(c => c.method === "memberPermissions" && typeof c.args[2] === "string");

for (const storage of ["bot", "server"] as const) describe(`events permissions: ${storage} storage`, () => {
  test("the owner reads every view and performs each kind of method", options, async () => {
    const rig = await start(storage), at = future();
    try {
      for (const [short, args] of adminReads) answered(await read(rig, short, args));
      assert.equal(answered(await call(rig, "save", saveArgs(at))).done, PAGE.posted);
      for (const view of ["upcoming", "past"]) answered(await read(rig, "list", { view }));
      assert.equal(answered(await call(rig, "signup", { event: 1, status: "going" })).done, "You're going. I'll ping you 30 minutes before it starts.");
      answered(await call(rig, "host", { event: 1, action: "answer", events_member: CY.id }));
      assert.equal(answered(await call(rig, "settings", { events_event_channel: HERE })).done, PAGE.saved);
      assert.equal(answered(await call(rig, "cancel", { event: 1, what: "this" })).done, PAGE.cancelledTold);
    } finally { rig.close(); }
  });

  test("a method called by hand, with no picker, refuses another server's channel for each channel setting with core's words, and saves and sends nothing", options, async () => {
    const rig = await start(storage);
    try {
      const before = state(rig);
      for (const [key, label] of [["events_event_channel", "Events channel"], ["events_alert_channel", "Staff alerts"]] as const) {
        for (const foreign of [IDS.otherGeneral, channelId(99)]) {
          const reply = await call(rig, "settings", { events_event_channel: HERE, events_alert_channel: HERE, [key]: foreign });
          assert.deepEqual([reply.run.outcome.ok, reply.run.outcome.reason], [false, "refused"], `${key}: ${foreign}`);
          assert.match(String(reply.refusal), new RegExp(`^${label} takes a channel of this server`));
          noWrites(rig, before, reply);
        }
      }
    } finally { rig.close(); }
  });

  test("Manage Server alone reads everything but save, cancel and host need Manage Messages", options, async () => {
    const { rig, at } = await seed(storage);
    try {
      for (const [short, args] of [...adminReads, ["list", { view: "upcoming" }], ["list", { view: "past" }]] as Array<[string, Args]>) answered(await read(rig, short, args, "manager"));
      const before = state(rig);
      for (const [short, args] of hostActions(at)) {
        const reply = await call(rig, short, args, "manager");
        refused(reply, "You need Manage Messages in this server to do that.");
        assert.deepEqual(reply.run.sql, []); noWrites(rig, before, reply);
      }
      // Settings needs Manage Server alone, and asks Discord freshly on every press.
      assert.equal(answered(await call(rig, "settings", { events_event_channel: HERE }, "manager")).done, PAGE.saved);
      rig.inServer.set(`${G}:${BO.id}`, ["view", "send"]);
      const lost = await call(rig, "settings", {}, "manager");
      refused(lost, "You need Manage Server in this server to do that.");
      assert.deepEqual(lost.run.sql, []);
    } finally { rig.close(); }
  });

  test("staff without Manage Server and plain members cannot enter admin handlers", options, async () => {
    const { rig, at } = await seed(storage);
    try {
      for (const who of ["staff", "member"] as const) {
        for (const [short, args] of adminReads) atDoor(await read(rig, short, args, who));
        for (const [short, args] of [...hostActions(at), ["settings", {}]] as Array<[string, Args]>) atDoor(await call(rig, short, args, who));
        answered(await read(rig, "list", { view: "upcoming" }, who));
        refused(await read(rig, "list", { view: "past" }, who), "Only server managers can see past events.");
      }
      const reply = await call(rig, "signup", { event: 2, status: "going" }, "member");
      answered(reply);
      assert.deepEqual(rig.query("select user_id, status from events_rsvps where event_id = 2"), [{ user_id: CY.id, status: "going" }]);
    } finally { rig.close(); }
  });

  test("an editor outside the server can read but every action is refused before SQL", options, async () => {
    const { rig, at } = await seed(storage);
    try {
      for (const [short, args] of adminReads) answered(await read(rig, short, args, "editor"));
      const before = state(rig);
      for (const [short, args] of [...hostActions(at), ["settings", {}], ["signup", { event: 1, status: "going" }]] as Array<[string, Args]>) {
        const reply = await call(rig, short, args, "editor");
        refused(reply, "Only people in Guild A can use this.");
        assert.deepEqual(reply.run.sql, []); noWrites(rig, before, reply);
      }
    } finally { rig.close(); }
  });

  test("the second server finds none of the first server's ids and changes neither server", options, async () => {
    const rig = await start(storage), at = future();
    try {
      await init(rig, OTHER);
      insertEvent(rig, 1, { title: "Guild A secret" }); signup(rig, 1, ADA, "going", at);
      insertEvent(rig, 700, { title: "Guild B public", channel_id: IDS.otherGeneral }, OTHER);
      rig.inServer.set(`${OTHER}:${PAGE_PEOPLE.otherServer.user.id}`, HOST);
      const beforeA = state(rig), beforeB = state(rig, OTHER);
      const listed = await data(rig, "list", { view: "upcoming" }, "otherServer");
      assert.deepEqual(listed.rows.map((r: any) => r.id), [700]); assert.equal(listed.total, 1);
      assert.doesNotMatch(JSON.stringify(listed), /Guild A secret/);
      for (const id of [1, 999999]) {
        assert.deepEqual(await data(rig, "people", { event: id }, "otherServer"), { rows: [], total: 0 });
        for (const [short, args] of [
          ["signup", { event: id, status: "going" }], ["cancel", { event: id, what: "this" }],
          ...["answer", "ping", "resume", "repost"].map(action => ["host", { event: id, action, events_member: ADA.id, message: "Hello" }]),
          ["save", saveArgs(at, { event: id })],
        ] as Array<[string, Args]>) {
          const reply = await call(rig, short, args, "otherServer");
          refused(reply, "That event isn't on any more."); noWrites(rig, beforeB, reply, OTHER);
          assert.equal(state(rig), beforeA);
          assert.ok(!reply.run.calls.some(c => c.args.includes(G)), "never asks Discord about server A");
        }
      }
    } finally { rig.close(); }
  });

  test("a hidden channel is absent from the member's rows and total, and signup changes nothing", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1, { channel_id: HERE, title: "Visible" });
      insertEvent(rig, 2, { channel_id: IDS.spam, title: "Staff secret" });
      rig.refusals.set(`memberPermissions:${IDS.spam}`, new Error("no"));
      const list = await data(rig, "list", { view: "upcoming" }, "member");
      assert.deepEqual([list.total, list.rows.map((r: any) => r.id)], [1, [1]]);
      assert.doesNotMatch(JSON.stringify(list), /Staff secret/);
      const before = state(rig), denied = await call(rig, "signup", { event: 2, status: "going" }, "member");
      refused(denied, "That event isn't on any more."); noWrites(rig, before, denied);
      assert.deepEqual(rig.query("select * from events_rsvps"), []);
      assert.deepEqual(rig.query("select * from events_probe"), []);
    } finally { rig.close(); }
  });

  test("visibility asks at most three channels, once each, before counting and paging", options, async () => {
    const rig = await start(storage), at = future();
    try {
      for (let n = 1; n <= 24; n++) insertEvent(rig, n, { channel_id: channelId(Math.ceil(n / 2)), starts_at: at + n * MINUTE, ends_at: at + n * MINUTE + HOUR });
      rig.refusals.set(`memberPermissions:${channelId(3)}`, new Error("no"));
      for (const page of [1, 2]) {
        const reply = await read(rig, "list", { view: "upcoming", limit: 3, page }, "member"), list = answered(reply);
        // Channels 1, 2 and 3 are asked (events 1 to 6); channel 3 is hidden, so events 5 and 6 are out and the rest are not asked.
        const expected = [1, 2, 3, 4];
        assert.equal(list.total, 4);
        assert.deepEqual(list.rows.map((r: any) => r.id), expected.slice((page - 1) * 3, page * 3));
        const calls = channelReads(reply);
        assert.equal(calls.length, 3);
        assert.deepEqual(new Set(calls.map(c => c.args[2])), new Set([channelId(1), channelId(2), channelId(3)]));
      }
    } finally { rig.close(); }
  });

  test("signup rejects extra member, user and guild arguments at camel's door", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1);
      const before = state(rig);
      for (const field of ["member", "user", "guild", "events_member"]) {
        const reply = await call(rig, "signup", { event: 1, status: "going", [field]: BO.id }, "member");
        atDoor(reply); noWrites(rig, before, reply);
      }
    } finally { rig.close(); }
  });

  test("member rows show only the caller's answer and no other person's name or id", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1, { host_name: "Private host Ada" });
      signup(rig, 1, { ...BO, name: "Private answer Bo" }, "maybe", at);
      signup(rig, 1, CY, "going", at + 1);
      const cy = await data(rig, "list", { view: "upcoming" }, "member");
      const dee = await data(rig, "list", { view: "upcoming" }, "staff");
      assert.equal(cy.rows[0].mine_tag, "You're going"); assert.equal(dee.rows[0].mine_tag, undefined);
      for (const reply of [cy, dee]) {
        const whole = JSON.stringify(reply);
        for (const id of [ADA.id, BO.id, CY.id, DEE.id]) assert.ok(!whole.includes(id), `member row leaks ${id}`);
        assert.doesNotMatch(whole, /Private answer Bo|"user_id"|"host_id"|"Maybe"/);
        // The posted card says "Hosted by <name>" to everyone, so the page may too (and only the name, never the id).
        assert.equal(reply.rows[0].host_name, "Private host Ada");
      }
    } finally { rig.close(); }
  });

  for (const kind of ["paused", "no card"] as const) test(`${kind} is absent and gone to a member guessing its id`, options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1, kind === "paused" ? { state: "paused", message_id: null, rule: rule(at) } : kind === "no card" ? { message_id: null } : { card_gone: 1 });
      const before = state(rig);
      const denied = await call(rig, "signup", { event: 1, status: "going" }, "member");
      refused(denied, "That event isn't on any more."); noWrites(rig, before, denied);
      assert.deepEqual(await data(rig, "list", { view: "upcoming" }, "member"), { rows: [], total: 0 });
    } finally { rig.close(); }
  });

  test("an event whose card was deleted is still on: a member sees it without the card link and can answer", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1, { card_gone: 1 });
      const row = (await data(rig, "list", { view: "upcoming" }, "member")).rows[0];
      assert.deepEqual([row.id, row.can_going, row.can_maybe, row.can_no, row.message_id], [1, true, true, true, undefined]);
      const reply = await call(rig, "signup", { event: 1, status: "going" }, "member");
      assert.match(answered(reply).done, /^You're going/);
      assert.deepEqual(rig.query("select user_id, status from events_rsvps"), [{ user_id: CY.id, status: "going" }]);
    } finally { rig.close(); }
  });

  test("a member no longer in the server cannot sign up", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1); rig.inServer.set(`${G}:${CY.id}`, null);
      const before = state(rig), denied = await call(rig, "signup", { event: 1, status: "going" }, "member");
      refused(denied, "Only people in Guild A can use this.");
      assert.deepEqual(denied.run.sql, []); noWrites(rig, before, denied);
    } finally { rig.close(); }
  });

  test("posting needs both View Channel and Send Messages; a failed read grants neither", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1); signup(rig, 1, ADA, "going", at);
      insertEvent(rig, 2, { card_gone: 1 });
      insertEvent(rig, 3, { state: "paused", message_id: null, rule: rule(at) });
      const actions: Array<[string, Args]> = [
        ["save", saveArgs(at)], ["save", saveArgs(at, { event: 1 })], ["cancel", { event: 1, what: "this" }],
        ["host", { event: 1, action: "ping", message: "Hello" }], ["host", { event: 1, action: "answer", events_member: CY.id }],
        ["host", { event: 2, action: "repost" }], ["host", { event: 3, action: "resume" }],
        ["settings", { events_event_channel: HERE }], ["settings", { events_alert_channel: HERE }],
      ];
      for (const mode of ["cannot see", "cannot send", "read fails"]) {
        rig.inServer.set(`${G}:${BO.id}`, mode === "cannot see" ? ["manageServer", "manageMessages", "send"] : mode === "cannot send" ? ["manageServer", "manageMessages", "view"] : HOST);
        if (mode === "read fails") rig.refusals.set(`memberPermissions:${HERE}`, new Error("no"));
        const before = state(rig);
        for (const [short, args] of actions) {
          const reply = await call(rig, short, args, "manager");
          refused(reply, PAGE.cantPost); noWrites(rig, before, reply);
        }
        assert.equal(rig.query("select * from events_events").length, 3);
      }
    } finally { rig.close(); }
  });

  test("a timed-out manager is told why and no staff action reaches SQL", options, async () => {
    const rig = await start(storage), at = future(), original = RecordingDiscordHost.prototype.fetchMember;
    try {
      insertEvent(rig, 1);
      RecordingDiscordHost.prototype.fetchMember = async function (guild, user) {
        const member = await original.call(this, guild, user);
        return user === BO.id ? { ...member, timedOutUntil: Date.now() + HOUR } : member;
      };
      rig.inServer.set(`${G}:${BO.id}`, ["view", "history"]);
      const before = state(rig);
      for (const [short, args] of [...hostActions(at), ["settings", {}]] as Array<[string, Args]>) {
        const reply = await call(rig, short, args, "manager");
        refused(reply, "You're timed out in this server, so you can't do that until it ends.");
        assert.deepEqual(reply.run.sql, []); noWrites(rig, before, reply);
        assert.deepEqual(reply.run.calls.map(c => c.method), ["memberPermissions", "fetchMember"]);
      }
    } finally { RecordingDiscordHost.prototype.fetchMember = original; rig.close(); }
  });
});
