// Character's page methods against the existing Discord controls, in both storage modes. Settings keep their hooks;
// forgetting keeps other servers, DMs and each person's opt-out. Refusals undo writes, and the small log records only
// successful changes. No test reads a note through the page; the database is inspected between events.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import type { Ctx } from "camel-bots";
import type { PageCaller } from "../templates/lib/core/index.ts";
import { cleanValue } from "../templates/lib/core/settings.ts";
import { Permissions } from "../src/discord/api.ts";
import { memberPermissions } from "../src/discord/manage.ts";
import { IDS, PAGE_PEOPLE, type Run, type TemplateRig } from "./template-harness.ts";
import { act, characterRig, noteRows, notes, ok, options, person, read, ready, readyDms, revisions, setStored, storedSettings, UNKNOWN } from "./templates-character-page-rig.ts";
import { TIMED_OUT } from "./templates-moderation-rig.ts";
import { PAGE } from "../templates/lib/character/copy.ts";
import { SETTINGS, type CharacterCore } from "../templates/lib/character/settings.ts";
import { dashboardUi } from "../templates/lib/character/dashboard.ts";
import { forgetServer } from "../templates/lib/character/memory.ts";

const refusals: string[] = [];
function said(run: Run, words: string): void {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  assert.deepEqual(run.actions, []);
  refusals.push(words);
}
function done(run: Run, words: string): void { ok(run); assert.deepEqual(run.outcome.result, { done: words }); }

async function seed(rig: TemplateRig, at: number) {
  await ready(rig); await ready(rig, IDS.guildB); await readyDms(rig);
  for (const guild of [IDS.guildA, IDS.guildB, null]) {
    for (const user of [IDS.bo, IDS.cy, UNKNOWN]) person(rig, guild, user, { first_at: at - 86400000, last_at: at, memory_off: user === IDS.bo ? 1 : 0 });
    notes(rig, guild, IDS.bo, guild === IDS.guildA ? ["Has a corgi", "Learning bass"] : [guild === null ? "A private DM note" : "A different server's note"], at);
    notes(rig, guild, IDS.cy, [guild === IDS.guildA ? "Likes tea" : guild === null ? "A second private DM note" : "Another server's second note"], at);
  }
}
const snapshot = (rig: TemplateRig) => [IDS.guildA, IDS.guildB, null].map(guild => ({ notes: noteRows(rig, guild), people: revisions(rig, guild) }));
const timerRows = (rig: TemplateRig) => rig.query<{ kind: string; key: string; due: number; data: string | null }>("select kind, key, due, data from core_timers where kind = 'starter'");
const offAt = (rig: TemplateRig) => rig.query<{ memory_off_at: number | null }>("select memory_off_at from character_servers where guild_id = ?", IDS.guildA)[0]?.memory_off_at;

for (const storage of ["bot", "server"] as const) describe(`character page actions: ${storage} storage`, () => {
  test("set and /settings store the same values and run the same memory and starter hooks", options, async () => {
    const page = await characterRig(storage), card = await characterRig(storage);
    try {
      const now = Date.now(); await seed(page, now); await seed(card, now);
      const opened = await card.command("settings"); ok(opened);
      const messageId = card.lastMessageId(opened);
      ok(await card.click("core:s:go", { messageId, values: ["character"] }));
      const flip = async (on: boolean) => {
        done(await act(page, "set", { memory: on }), PAGE.toggled.memory[on ? "on" : "off"]);
        ok(await card.click("core:s:flip:character:memory", { messageId }));
        assert.deepEqual(storedSettings(page), storedSettings(card));
        assert.deepEqual(revisions(page, null), revisions(card, null));
        if (on) assert.deepEqual([offAt(page), offAt(card)], [null, null]);
        else for (const rig of [page, card]) assert.ok(Number(offAt(rig)) >= now && Number(offAt(rig)) <= Date.now());
      };
      await flip(false);
      assert.deepEqual(revisions(page, null).map(row => row.notes_rev), storage === "bot" ? [1, 1, 0] : [0, 0, 0]);
      await flip(true);
      const steps: Array<{ args: Record<string, unknown>; customId: string; click: Parameters<TemplateRig["click"]>[1] }> = [
        { args: { character_chatChannels: [IDS.levels, IDS.general] }, customId: "core:s:set:character:chatChannels", click: { values: [IDS.levels, IDS.general] } },
        { args: { joinIn: "sometimes" }, customId: "core:s:set:character:joinIn", click: { values: ["sometimes"] } },
        { args: { dailyReplies: 1200 }, customId: "core:s:ask:character:dailyReplies", click: { modal: "core-value", fields: { value: "1,200" } } },
        { args: { serverNotes: "  Board games on Fridays.\nBring a friend.  " }, customId: "core:s:ask:character:serverNotes", click: { modal: "core-text", fields: { value: "  Board games on Fridays.\nBring a friend.  " } } },
      ];
      for (const step of steps) {
        done(await act(page, "set", step.args), PAGE.saved);
        ok(await card.click(step.customId, { ...step.click, messageId }));
        assert.deepEqual(storedSettings(page), storedSettings(card));
        assert.deepEqual(snapshot(page), snapshot(card));
      }
      const a = timerRows(page), b = timerRows(card);
      assert.equal(a.length, 1); assert.equal(b.length, 1);
      assert.deepEqual(a.map(({ due, ...row }) => row), b.map(({ due, ...row }) => row));
      for (const { due } of [...a, ...b]) assert.ok(due >= now + 3 * 3_600_000 && due <= Date.now() + 3 * 3_600_000);
      assert.equal(storedSettings(page).serverNotes, "Board games on Fridays.\nBring a friend.");
      done(await act(page, "set", { serverNotes: "   " }), PAGE.saved);
      ok(await card.click("core:s:ask:character:serverNotes", { messageId, modal: "core-text", fields: { value: "   " } }));
      assert.deepEqual(storedSettings(page), storedSettings(card));
      assert.equal(storedSettings(page).serverNotes, "");
    } finally { page.close(); card.close(); }
  });

  test("toggle words, saved forms, and a repeated toggle with no log or hook", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig, Date.now());
      for (const key of ["memory", "pictures", "starter"] as const) {
        done(await act(rig, "set", { [key]: false }), PAGE.toggled[key].off);
        const log = (await read(rig, "overview")).changes, before = snapshot(rig), stamp = offAt(rig);
        done(await act(rig, "set", { [key]: false }), PAGE.saved);
        assert.deepEqual((await read(rig, "overview")).changes, log);
        assert.deepEqual(snapshot(rig), before);
        assert.equal(offAt(rig), stamp);
        done(await act(rig, "set", { [key]: true }), PAGE.toggled[key].on);
      }
      done(await act(rig, "set", { joinIn: "off", content: "kids" }), PAGE.saved);
      assert.equal((await read(rig, "overview")).changes[0].what, PAGE.log.changed([SETTINGS.joinIn.label, SETTINGS.content.label]));
    } finally { rig.close(); }
  });

  test("a thread picked as a chat channel in /settings stays when the page saves its channels unchanged; a quiet channel added beside it is checked", options, async () => {
    const rig = await characterRig(storage);
    try {
      await ready(rig);
      // A thread: /settings' picker offers threads (channelTypes), Discord's channel list (checkSettingIn's) has none.
      const THREAD = "200000000000000099";
      setStored(rig, { chatChannels: [THREAD] });
      const saved = await act(rig, "set", { character_chatChannels: [THREAD], character_quietChannels: [IDS.spam] });
      ok(saved);
      assert.deepEqual(saved.outcome.result, { done: PAGE.saved });
      assert.deepEqual([storedSettings(rig).chatChannels, storedSettings(rig).quietChannels], [[THREAD], [IDS.spam]]);
      assert.equal((await read(rig, "overview")).changes[0].what, PAGE.log.changed([SETTINGS.quietChannels.label]));
    } finally { rig.close(); }
  });

  test("bad settings say why without keeping any change", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig, Date.now());
      const before = snapshot(rig), settings = storedSettings(rig);
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ dailyReplies: 5 }, PAGE.notTaken.dailyReplies!], [{ serverNotes: "x".repeat(1001) }, PAGE.notTaken.serverNotes!],
        [{ character_chatChannels: ["abc"] }, PAGE.reload], [{}, PAGE.reload],
        // Another server's channel (core.checkSettingIn reads this server's channels).
        [{ character_chatChannels: [IDS.otherGeneral] }, PAGE.notHere.chatChannels],
        [{ character_quietChannels: [IDS.general, IDS.otherGeneral] }, PAGE.notHere.quietChannels],
        // Memory is written first. The later refusal must roll that write back too.
        [{ memory: false, dailyReplies: 5 }, PAGE.notTaken.dailyReplies!],
      ];
      for (const [args, words] of cases) {
        said(await act(rig, "set", args), words);
        assert.deepEqual(storedSettings(rig), settings);
        assert.deepEqual(snapshot(rig), before);
        assert.deepEqual((await read(rig, "overview")).changes, []);
      }
      const tooMany = await act(rig, "set", { character_chatChannels: Array.from({ length: 11 }, (_, n) => String(400000000000000001n + BigInt(n))) });
      assert.equal(tooMany.outcome.ok, false);
      assert.ok(tooMany.outcome.reason === "request" || tooMany.outcome.reason === "refused");
      assert.ok(tooMany.outcome.error);
      assert.deepEqual(tooMany.actions, []);
      if (tooMany.outcome.reason === "refused") said(tooMany, PAGE.notTaken.chatChannels!);
      assert.deepEqual(storedSettings(rig), settings);
      assert.deepEqual(snapshot(rig), before);
      assert.deepEqual((await read(rig, "overview")).changes, []);
      // The requested integer input rejects 2.5 at camel's door, before the handler's PAGE wording can run.
      const fraction = await act(rig, "set", { dailyReplies: 2.5 });
      assert.deepEqual([fraction.outcome.ok, fraction.outcome.reason, fraction.sql, fraction.calls], [false, "request", [], []]);
      assert.deepEqual(storedSettings(rig), settings);
    } finally { rig.close(); }
    const noPictures = await characterRig(storage, [["export const PICTURES: boolean = true;", "export const PICTURES: boolean = false;"]]);
    try {
      await ready(noPictures);
      const before = storedSettings(noPictures);
      said(await act(noPictures, "set", { pictures: true }), PAGE.noPictures);
      assert.deepEqual(storedSettings(noPictures), before);
      assert.deepEqual((await read(noPictures, "overview")).changes, []);
    } finally { noPictures.close(); }
  });

  for (const picked of [false, true]) test(`forget person by ${picked ? "member picker" : "row and count"} and the memories card leave identical notes, revisions and opt-outs in every place`, options, async () => {
    const page = await characterRig(storage), card = await characterRig(storage);
    try {
      const now = Date.now(); await seed(page, now); await seed(card, now);
      const beforeB = noteRows(page, IDS.guildB), beforeDm = noteRows(page, null);
      done(await act(page, "forget", { scope: "person", ...(picked ? { character_member: IDS.bo } : { member: IDS.bo, count: 2 }) }), PAGE.forgotPerson(2));
      const user = PAGE_PEOPLE.manager.user, opened = await card.command("memories", {}, { user }); ok(opened);
      const messageId = card.lastMessageId(opened);
      ok(await card.click("character:all", { user, messageId }));
      ok(await card.click("character:all:yes", { user, messageId }));
      assert.deepEqual(snapshot(page), snapshot(card));
      assert.ok(noteRows(page, IDS.guildA).every(row => row.user_id !== IDS.bo));
      assert.deepEqual(noteRows(page, IDS.guildB), beforeB); assert.deepEqual(noteRows(page, null), beforeDm);
      assert.equal(revisions(page, IDS.guildA).find(row => row.user_id === IDS.bo)?.memory_off, 1);
      assert.equal(revisions(page, IDS.guildA).find(row => row.user_id === IDS.bo)?.notes_rev, 1);
      assert.equal(revisions(page, null).find(row => row.user_id === IDS.bo)?.notes_rev, storage === "bot" ? 1 : 0);
      const log = (await read(page, "overview")).changes;
      assert.equal(log.length, 1);
      assert.deepEqual([log[0].member, log[0].what], [IDS.bo, PAGE.log.forgotPerson(2)]);
    } finally { page.close(); card.close(); }
  });

  test("forget person refuses stale or missing row counts, missing notes, bad members, another server's member and conflicting picker arguments", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig, Date.now());
      const onlyB = "388888888888888888"; notes(rig, IDS.guildB, onlyB, ["B alone"]);
      const before = snapshot(rig);
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ scope: "person", member: IDS.bo, count: 1 }, PAGE.changed],
        [{ scope: "person", member: UNKNOWN, count: 0 }, PAGE.noNotes],
        [{ scope: "person", member: "abc", count: 1 }, PAGE.reload],
        [{ scope: "person", member: onlyB, count: 1 }, PAGE.noNotes],
        [{ scope: "person", character_member: UNKNOWN }, PAGE.noNotes],
        [{ scope: "person", character_member: onlyB }, PAGE.noNotes],
        [{ scope: "person", character_member: "abc" }, PAGE.reload],
        [{ scope: "person", member: IDS.bo, character_member: IDS.cy }, PAGE.reload],
        [{ scope: "person", member: IDS.bo, character_member: IDS.bo, count: 2 }, PAGE.reload],
        [{ scope: "server", character_member: IDS.bo, count: 3 }, PAGE.reload],
        [{ scope: "person", member: IDS.bo }, PAGE.reload],
        [{ scope: "server" }, PAGE.reload],
      ];
      for (const [args, words] of cases) {
        said(await act(rig, "forget", args), words);
        assert.deepEqual(snapshot(rig), before);
        assert.deepEqual((await read(rig, "overview")).changes, []);
      }
    } finally { rig.close(); }
  });

  test("a timed-out admin cannot forget notes with the member picker, and is told why before any SQL", options, async () => {
    const rig = await characterRig(storage), manager = PAGE_PEOPLE.manager.user;
    try {
      await seed(rig, Date.now());
      const before = snapshot(rig), role = "100000000000000011", until = Date.now() + 86_400_000;
      const roles = [
        { id: IDS.guildA, permissions: String(Permissions.VIEW_CHANNEL | Permissions.SEND_MESSAGES | Permissions.READ_MESSAGE_HISTORY) },
        { id: role, permissions: String(Permissions.MANAGE_GUILD) },
      ];
      const hostSays = (timedOutUntil?: number) => memberPermissions({ id: IDS.guildA, owner: IDS.ada }, roles,
        { id: manager.id, roles: [role], ...(timedOutUntil ? { timedOutUntil } : {}) }, null);
      assert.ok(hostSays().includes("manageServer"));
      assert.deepEqual(hostSays(until), ["view", "history"]);
      rig.roles.set(manager.id, new Set([role]));
      rig.inServer.set(`${IDS.guildA}:${manager.id}`, hostSays(until));
      TIMED_OUT.set(manager.id, until);
      const run = await act(rig, "forget", { scope: "person", character_member: IDS.cy }, "manager");
      said(run, "You're timed out in this server, so you can't do that until it ends.");
      assert.deepEqual(run.sql, []);
      assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions", "fetchMember"]);
      assert.deepEqual(snapshot(rig), before);
      assert.deepEqual((await read(rig, "overview")).changes, []);
    } finally { TIMED_OUT.delete(manager.id); rig.close(); }
  });

  test("forget server deletes only its notes, bumps only affected people, and checks its confirmation count", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig, Date.now());
      const before = snapshot(rig);
      said(await act(rig, "forget", { scope: "server", count: 2 }), PAGE.changed);
      said(await act(rig, "forget", { scope: "server", member: IDS.bo, count: 3 }), PAGE.reload);
      assert.deepEqual(snapshot(rig), before);
      done(await act(rig, "forget", { scope: "server", count: 3 }), PAGE.forgotServer(3, 2));
      assert.deepEqual(noteRows(rig, IDS.guildA), []);
      assert.deepEqual(noteRows(rig, IDS.guildB), before[1]!.notes); assert.deepEqual(noteRows(rig, null), before[2]!.notes);
      assert.deepEqual(revisions(rig, IDS.guildA), before[0]!.people.map(row => ({ ...row, notes_rev: row.user_id === UNKNOWN ? 0 : 1 })));
      assert.deepEqual(revisions(rig, IDS.guildB), before[1]!.people);
      assert.deepEqual(revisions(rig, null), before[2]!.people.map(row => ({ ...row, notes_rev: storage === "bot" && row.user_id !== UNKNOWN ? 1 : 0 })));
      const after = snapshot(rig);
      said(await act(rig, "forget", { scope: "server", count: 0 }), PAGE.noNotesHere);
      assert.deepEqual(snapshot(rig), after);
      assert.deepEqual((await read(rig, "overview")).changes.map((row: { what: string; member?: string }) => [row.what, row.member]), [[PAGE.log.forgotServer(3, 2), undefined]]);
    } finally { rig.close(); }
  });

  test("the log says who changed what, newest first, and keeps thirty entries", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig, Date.now());
      done(await act(rig, "set", { pictures: false }), PAGE.toggled.pictures.off);
      done(await act(rig, "forget", { scope: "person", member: IDS.bo, count: 2 }, "manager"), PAGE.forgotPerson(2));
      let changes = (await read(rig, "overview")).changes;
      assert.deepEqual(changes.map((row: Record<string, unknown>) => [row.id, row.by, row.what, row.member]),
        [[2, "Bo", PAGE.log.forgotPerson(2), IDS.bo], [1, "Ada", PAGE.log.turned(SETTINGS.pictures.label, false), undefined]]);
      for (let n = 0; n < 32; n++) done(await act(rig, "set", { serverNotes: `Friday game night ${n}.` }), PAGE.saved);
      changes = (await read(rig, "overview")).changes;
      assert.equal(changes.length, 30);
      assert.deepEqual(changes.map((row: { id: number }) => row.id), Array.from({ length: 30 }, (_, n) => 34 - n));
      assert.ok(changes.every((row: { what: string }) => row.what === PAGE.log.changed([SETTINGS.serverNotes.label])));
    } finally { rig.close(); }
  });
});

test("the core checker uses PAGE's setting refusals and only passes safe words for other settings", async () => {
  const handler = dashboardUi.methods!.set!.run;
  const who = { guild: { id: IDS.guildA, name: "Guild A" }, user: PAGE_PEOPLE.owner.user, refuse(words: string): never { throw new Error(words); } } as PageCaller;
  // Call the handler directly for 2.5: its integer schema normally stops that value earlier.
  assert.equal(cleanValue(SETTINGS.dailyReplies, 2.5), undefined);
  const refused = async (key: keyof typeof SETTINGS, value: unknown, words: string | undefined, expected: string) => {
    const checked: unknown[][] = [];
    const core = { settings: async () => ({}), setSetting: async () => { assert.fail("a refused setting cannot be stored"); },
      checkSetting: (key: string, value: unknown) => { checked.push([key, value]); return { ok: false, words }; },
      // Channels are checked against the server (core 6's checkSettingIn); the rest by shape.
      checkSettingIn: async (_guild: string, key: string, value: unknown) => { checked.push([key, value]); return { ok: false, words }; },
    } as unknown as CharacterCore;
    const input = key === "chatChannels" || key === "quietChannels" ? `character_${key}` : key;
    await assert.rejects(async () => handler({ [input]: value }, who, {} as Ctx, core), error => error instanceof Error && error.message === expected);
    assert.deepEqual(checked, [[key, value]]);
    refusals.push(expected);
  };
  for (const words of [undefined, "", "x".repeat(201), "Missing period", "Bad <@123>.", "Bad <#123>.", "Bad <t:123:R>.", "Bad </settings:123>.", "Bad 123456789012345."]) {
    await refused("dailyReplies", 2.5, words, PAGE.notTaken.dailyReplies!);
    await refused("joinIn", "bad", words, PAGE.reload);
  }
  await refused("dailyReplies", 2.5, "Please choose fewer replies.", PAGE.notTaken.dailyReplies!);
  await refused("joinIn", "bad", "Please choose when to join in.", "Please choose when to join in.");
  for (const key of ["chatChannels", "quietChannels"] as const) {
    const ids = Array.from({ length: SETTINGS[key].max + 1 }, (_, n) => String(400000000000000001n + BigInt(n)));
    await refused(key, ids, "Please choose fewer channels.", PAGE.notTaken[key]!);
    await refused(key, ["abc"], "Please choose a channel.", PAGE.reload);
    // Good ids core refused: not this server's (or not ones the bot can see).
    await refused(key, ids.map(() => IDS.general), "Please choose a channel.", PAGE.notHere[key]);
  }
});

test("forgetServer rejects the DM scope before reading, and an empty server does not write", async () => {
  const calls: Array<[string, unknown[]]> = [];
  const ctx = { sql: {
    query: async (sql: string, ...args: unknown[]) => { calls.push([sql, args]); return [{ notes: 0, people: 0 }]; },
    exec: async () => { assert.fail("no write for an empty server"); },
  } } as unknown as Ctx;
  await assert.rejects(() => forgetServer(ctx, ""), { message: "forgetServer needs a server" });
  assert.deepEqual(calls, []);
  assert.deepEqual(await forgetServer(ctx, IDS.guildA), { notes: 0, people: 0 });
  assert.deepEqual(calls, [["select count(*) as notes, count(distinct user_id) as people from character_notes where guild_id = ?", [IDS.guildA]]]);
});

test.after(() => {
  // Sweep every refusal collected above, including the timeout gate and checkSetting's guarded words.
  assert.ok(refusals.length > 0);
  for (const words of refusals) {
    assert.ok(words.length > 0 && words.length <= 200 && words.endsWith("."), words);
    assert.doesNotMatch(words, /<@|<#|<t:|<\/|\d{15,}/);
  }
});
