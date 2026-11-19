// Fix round 3b for events: restoring markup on edit (whole words only, prefix and suffix kept, links kept, nothing
// invented, never cut), names that cannot ping, a swapped @here, the answer wait kept in the caller's own rows, no role
// ping from the page, new channels from the server's listing, and what a manager without View Channel is told.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { PAGE } from "../templates/lib/events/config.ts";
import { restoreMarkup } from "../templates/lib/events/dashboard.ts";
import { IDS } from "./template-harness.ts";
import { BO, CY, HERE, HOUR, answered, call, channelId, data, event, future, init, insertEvent, iso, refused, saveArgs, signup, skip, start, state } from "./templates-events-rig.ts";

const options = { skip, timeout: 240_000 };
const HOST = ["manageServer", "manageMessages", "view", "send", "history"] as const;
const ROLE = "400000000000000009";
const T = "<t:1700000000:R>", TIME = "Nov 14, 2023, 10:13 PM UTC";

describe("restoreMarkup: the round 3b rule", () => {
  test("an ordinary word never takes a token: 'time' and 'a time' stay words", () => {
    const stored = `It's time to vote! Polls close ${T}.`;
    assert.equal(restoreMarkup(stored, `It's time to vote now! Polls close ${TIME}.`), `It's time to vote now! Polls close ${T}.`);
    assert.equal(restoreMarkup(`Sometimes we stream at ${T}.`, `Sometimes we play at ${TIME}.`), `Sometimes we play at ${T}.`);
    assert.equal(restoreMarkup(`One round at a time. Kickoff ${T}.`, `One game at a time. Kickoff ${TIME}.`), `One game at a time. Kickoff ${T}.`);
  });

  test("a token the person took out is not invented again", () => {
    assert.equal(restoreMarkup(`Join us ${T}. Free time after.`, "Join us soon. Free time after."), "Join us soon. Free time after.");
    assert.equal(restoreMarkup(`Join us ${T}. Free time after.`, "Join us soon. Free after."), "Join us soon. Free after.");
  });

  test("reworded text puts a token back only where its own word is, each kind in its order, once", () => {
    const stored = "Ping <@&400000000000000009> then read <#200000000000000001>.";
    // Reordered: the role comes first in the saved text and the channel first in the new one; both come back (fix round 5).
    const out = restoreMarkup(stored, "Read #channel first, then ping @role.");
    assert.equal(out, "Read <#200000000000000001> first, then ping <@&400000000000000009>.");
    assert.equal(restoreMarkup("Host <@300000000000000007> in <#200000000000000001>", "In #channel, hosted by @user"), "In <#200000000000000001>, hosted by <@300000000000000007>");
    assert.equal(restoreMarkup(stored, "Ping @role then read #channel, #channel."), "Ping <@&400000000000000009> then read <#200000000000000001>, #channel.");
    assert.equal(restoreMarkup(stored, "Ping everyone then read #channels."), "Ping everyone then read #channels.");
  });

  test("an id in a link stays; a link beside the word 'where' survives", () => {
    const link = "https://discord.com/channels/123456789012345678/123456789012345679";
    const stored = `Where? ${link} at ${T}`;
    assert.equal(restoreMarkup(stored, `Where to? ${link} at ${TIME}`), `Where to? ${link} at ${T}`);
  });

  test("the saved line breaks are kept and carriage returns go", () => {
    assert.equal(restoreMarkup("a\nb <#200000000000000001>", "a\r\nB #channel", true), "a\nB <#200000000000000001>");
  });
});

for (const storage of ["bot", "server"] as const) describe(`events fix round 3b: ${storage} storage`, () => {
  test("editing details keeps a link's ids and the times; an edit that grows past the limit is refused, never cut", options, async () => {
    const rig = await start(storage), at = future();
    try {
      const link = "https://discord.com/channels/123456789012345678/123456789012345679";
      const details = `Where? ${link}\nKickoff <t:1790000000:t>, ping <@&${ROLE}> in <#${HERE}>`;
      insertEvent(rig, 1, { details });
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const row = (await data(rig, "list", { view: "upcoming" })).rows[0];
      assert.ok(row.details.includes(link), "the page shows the link as it is");
      const moved = iso(event(rig).starts_at);
      answered(await call(rig, "save", saveArgs(at, { event: 1, events_start: moved, details: row.details.replace("Where?", "Where to?") }), "manager"));
      assert.equal(event(rig).details, details.replace("Where?", "Where to?"));
      // Every mention is longer than its word: many of them past 1,000 characters once restored.
      const many = Array.from({ length: 45 }, () => `<@&${ROLE}>`).join(" ");
      insertEvent(rig, 2, { details: many });
      const shown = (await data(rig, "list", { view: "upcoming" })).rows.find((r: any) => r.id === 2).details;
      const before = state(rig);
      refused(await call(rig, "save", saveArgs(at, { event: 2, events_start: iso(event(rig, 2).starts_at), details: `${shown} and some more words` }), "manager"), PAGE.tooLong("details", 1_000));
      assert.equal(state(rig), before);
    } finally { rig.close(); }
  });

  test("a name that reads @everyone or @here, or holds a mention, cannot ping from a card posted again", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1, { card_gone: 1, host_name: "@here" });
      signup(rig, 1, { id: CY.id, name: "@everyone" }, "going", Date.now() - HOUR);
      signup(rig, 1, { id: "300000000000000007", name: `<@&${ROLE}>` }, "maybe", Date.now() - HOUR);
      const reply = await call(rig, "host", { event: 1, action: "repost" });
      answered(reply);
      const posted = JSON.stringify(reply.run.actions);
      assert.doesNotMatch(posted, /@everyone|@here|<@&/);
      assert.match(posted, /@‍everyone|@\\u200deveryone/);
      assert.match(posted, /Hosted by @(‍|\\u200d)here/);
    } finally { rig.close(); }
  });

  test("an edit that swaps a saved @here for @everyone needs Mention Everyone; keeping @here does not", options, async () => {
    const rig = await start(storage), at = future();
    try {
      insertEvent(rig, 1, { place: "Lobby @here and @here" });
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const same = iso(event(rig).starts_at), before = state(rig);
      refused(await call(rig, "save", saveArgs(at, { event: 1, events_start: same, place: "Lobby @everyone and @here" }), "manager"), PAGE.everyone);
      assert.equal(state(rig), before);
      answered(await call(rig, "save", saveArgs(at, { event: 1, events_start: same, place: "Lobby @here and @here too" }), "manager"));
    } finally { rig.close(); }
  });

  test("the answer wait uses the caller's own rows: no cooldown rows, 3 s for this event, 1 s across events", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1); insertEvent(rig, 2); insertEvent(rig, 3);
      answered(await call(rig, "signup", { event: 1, status: "maybe" }, "member"));
      // Another event at once: any answer under a second ago counts.
      refused(await call(rig, "signup", { event: 2, status: "going" }, "member"), PAGE.waitAnswer);
      assert.deepEqual(rig.query("select * from core_cooldowns where name like 'events-signup%'"), []);
      // 2 s ago: another event may be answered, this one still waits.
      rig.exec("update events_rsvps set at = ? where event_id = 1", Date.now() - 2_000);
      answered(await call(rig, "signup", { event: 2, status: "going" }, "member"));
      rig.exec("update events_rsvps set at = ? where event_id = 2", Date.now() - 10_000);
      refused(await call(rig, "signup", { event: 1, status: "no" }, "member"), PAGE.waitAnswer);
      // 4 s ago: this event too.
      rig.exec("update events_rsvps set at = ? where event_id = 1", Date.now() - 4_000);
      answered(await call(rig, "signup", { event: 1, status: "no" }, "member"));
      assert.deepEqual(rig.query("select * from core_cooldowns where name like 'events-signup%'"), []);
      assert.doesNotMatch(readFileSync(new URL("../templates/lib/events/dashboard.ts", import.meta.url), "utf8"), /events-signup/);
    } finally { rig.close(); }
  });

  test("a manager without View Channel in the event's channel is told what is missing; a member reads the event as gone", options, async () => {
    const rig = await start(storage);
    try {
      insertEvent(rig, 1);
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, ["manageServer", "send", "history"]);
      rig.inServer.set(`${IDS.guildA}:${CY.id}`, ["send", "history"]);
      refused(await call(rig, "signup", { event: 1, status: "going" }, "manager"), PAGE.needView);
      refused(await call(rig, "signup", { event: 1, status: "going" }, "member"), PAGE.gone);
      assert.deepEqual(rig.query("select * from events_rsvps"), []);
    } finally { rig.close(); }
  });

  test("a new event's channel must be one the server lists as text or announcement: a thread id is refused, saved events keep working", options, async () => {
    const rig = await start(storage), at = future();
    try {
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const before = state(rig);
      // channelId(99) is no listed channel (a thread's id reads the same way).
      refused(await call(rig, "save", saveArgs(at, { events_channel: channelId(99) }), "manager"), PAGE.pickChannel);
      assert.equal(state(rig), before);
      answered(await call(rig, "save", saveArgs(at, { events_channel: channelId(5) }), "manager"));
      // An event saved in a channel the listing lacks can still be edited and answered.
      insertEvent(rig, 7, { channel_id: channelId(99) });
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      answered(await call(rig, "save", saveArgs(at, { event: 7, title: "Renamed", events_start: iso(event(rig, 7).starts_at) }), "manager"));
      answered(await call(rig, "signup", { event: 7, status: "going" }, "member"));
    } finally { rig.close(); }
  });

  test("an event made on the page never pings the events role, even with role pings on", options, async () => {
    const rig = await start(storage), at = future();
    try {
      const { files, modules } = await assembleTemplate(["events"]);
      files["bot.ts"] = botTs(modules, true, storage);
      files["lib/events/config.ts"] = files["lib/events/config.ts"]!.replace("ROLE_PINGS = false", "ROLE_PINGS = true");
      await rig.update(files);
      await init(rig);
      rig.exec("insert into core_settings (guild, module, value) values (?, 'events', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify({ pingRole: ROLE, eventChannel: HERE }));
      rig.inServer.set(`${IDS.guildA}:${BO.id}`, HOST);
      const reply = await call(rig, "save", saveArgs(at), "manager");
      answered(reply);
      assert.equal(event(rig).ping_role, 0);
      assert.doesNotMatch(JSON.stringify(reply.run.actions), /<@&/);
    } finally { rig.close(); }
  });
});
