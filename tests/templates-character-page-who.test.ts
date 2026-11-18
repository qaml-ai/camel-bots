// Character's page boundaries in both storage modes: camel admits reads, each action asks Discord again, editors
// outside the server cannot act, and server pages cannot see or delete another server's or a DM's notes. Page args
// never choose the caller or server. Malformed args either stop at camel's schema or get the handler's plain refusal.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { IDS, type Run, type TemplateRig } from "./template-harness.ts";
import { act, characterRig, noteRows, notes, ok, options, person, read, ready, readyDms, revisions, storedSettings, UNKNOWN } from "./templates-character-page-rig.ts";
import { PAGE } from "../templates/lib/character/copy.ts";
import { dashboardUi } from "../templates/lib/character/dashboard.ts";

const DATA: Array<[string, Record<string, unknown>]> = [["overview", {}], ["people", {}], ["person", { member: IDS.bo }]];
const METHODS: Array<[string, Record<string, unknown>]> = [["set", { pictures: false }], ["forget", { scope: "person", member: IDS.bo, count: 2 }]];
const UNKNOWN_PERSON = { notes: 0, memory_off: false, days: 0, none_line: PAGE.noNotes };
function refused(run: Run, words: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", words]);
  assert.deepEqual(run.actions, []);
}
function schemaRefused(run: Run) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.sql, run.calls, run.actions], [false, "request", [], [], []]);
}
async function seed(rig: TemplateRig) {
  await ready(rig); await ready(rig, IDS.guildB); await readyDms(rig);
  notes(rig, IDS.guildA, IDS.bo, ["A: likes chess", "A: plays bass"]); person(rig, IDS.guildA, IDS.bo);
  notes(rig, IDS.guildB, IDS.cy, ["B: plays cello"]); person(rig, IDS.guildB, IDS.cy);
  notes(rig, null, IDS.bo, ["DM: private plans"]); person(rig, null, IDS.bo);
}
const snapshot = (rig: TemplateRig) => [IDS.guildA, IDS.guildB, null].map(guild => ({ notes: noteRows(rig, guild), people: revisions(rig, guild) }));

for (const storage of ["bot", "server"] as const) describe(`character page permissions: ${storage} storage`, () => {
  test("the owner reads every data and can press both methods", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      for (const [name, args] of DATA) await read(rig, name, args, "owner");
      for (const [name, args] of METHODS) ok(await act(rig, name, args));
      assert.deepEqual(noteRows(rig, IDS.guildA), []);
      assert.equal(storedSettings(rig).pictures, false);
    } finally { rig.close(); }
  });

  test("manager reads make no Discord call; each press asks exactly once and notices revoked permission", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      for (const [name, args] of DATA) await read(rig, name, args, "manager");
      for (const [name, args] of METHODS) {
        const run = await act(rig, name, args, "manager"); ok(run);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
      }
      rig.inServer.set(`${IDS.guildA}:${IDS.bo}`, ["kick"]);
      const stopped = await act(rig, "set", { pictures: true }, "manager");
      refused(stopped, "You need Manage Server in this server to do that.");
      assert.deepEqual(stopped.sql, []);
      assert.deepEqual(stopped.calls.map(call => call.method), ["memberPermissions"]);
      assert.equal(storedSettings(rig).pictures, false);
    } finally { rig.close(); }
  });

  test("staff without Manage Server and plain members stop at camel's door for every handler", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      const before = snapshot(rig);
      for (const who of ["staff", "member"] as const) for (const [op, handlers] of [["data", DATA], ["method", METHODS]] as const) {
        for (const [name, args] of handlers) {
          const run = await rig.pageAs(who, op, `character_${name}`, args);
          schemaRefused(run);
          assert.equal(run.outcome.error, `This page ${op} is for server managers only`);
        }
      }
      assert.deepEqual(snapshot(rig), before);
      assert.deepEqual(storedSettings(rig), {});
    } finally { rig.close(); }
  });

  test("an editor outside the server may read but cannot act, before any SQL", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      const before = snapshot(rig);
      for (const [name, args] of DATA) await read(rig, name, args, "editor");
      for (const [name, args] of METHODS) {
        const run = await act(rig, name, args, "editor");
        refused(run, "Only people in Guild A can use this.");
        assert.deepEqual(run.sql, []);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
      }
      assert.deepEqual(snapshot(rig), before);
    } finally { rig.close(); }
  });

  test("a public-link server that refuses the caller's permission read stops every method before SQL", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      const before = snapshot(rig), settings = [IDS.guildA, IDS.guildB].map(guild => storedSettings(rig, guild));
      rig.addedByPublicLink = true;
      rig.refusals.set(`memberPermissions:${IDS.bo}`, "This server hasn't allowed Mochi to read permissions. Its link is off, so nobody can allow it there for now.");
      for (const [name, args] of METHODS) {
        const run = await act(rig, name, args, "manager");
        refused(run, "The bot can't check your permissions in this server.");
        assert.deepEqual(run.sql, []);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
        assert.deepEqual(snapshot(rig), before);
        assert.deepEqual([IDS.guildA, IDS.guildB].map(guild => storedSettings(rig, guild)), settings);
        assert.deepEqual((await read(rig, "overview")).changes, []);
      }
    } finally { rig.close(); }
  });

  test("Flo in B sees B's counts alone; an A-only id is indistinguishable from an unknown id, and deletes leave A", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      const before = snapshot(rig), overview = await read(rig, "overview", {}, "otherServer");
      assert.deepEqual([overview.notes_kept, overview.people_kept, overview.people_week], [1, 1, 1]);
      const people = await read(rig, "people", {}, "otherServer");
      assert.deepEqual([people.total, people.rows.map((row: { id: string }) => row.id)], [1, [IDS.cy]]);
      assert.deepEqual(await read(rig, "person", { member: IDS.bo }, "otherServer"), UNKNOWN_PERSON);
      assert.deepEqual(await read(rig, "person", { member: UNKNOWN }, "otherServer"), UNKNOWN_PERSON);
      refused(await act(rig, "forget", { scope: "person", member: IDS.bo, count: 2 }, "otherServer"), PAGE.noNotes);
      assert.deepEqual(snapshot(rig), before);
      const gone = await act(rig, "forget", { scope: "server", count: 1 }, "otherServer"); ok(gone);
      assert.deepEqual(gone.outcome.result, { done: PAGE.forgotServer(1, 1) });
      assert.deepEqual(noteRows(rig, IDS.guildB), []);
      assert.deepEqual(noteRows(rig, IDS.guildA), before[0]!.notes);
      assert.deepEqual(noteRows(rig, null), before[2]!.notes);
      assert.deepEqual((await read(rig, "overview")).changes, [], "B's log is B's even in the shared database");
    } finally { rig.close(); }
  });

  test("A counts only A when the same members have DM and B notes; both forget scopes leave those notes", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      notes(rig, IDS.guildB, IDS.bo, ["Bo in B"]);
      notes(rig, IDS.guildA, IDS.cy, ["Cy in A"]); person(rig, IDS.guildA, IDS.cy);
      notes(rig, null, IDS.cy, ["Cy in DMs"]); person(rig, null, IDS.cy);
      const beforeB = noteRows(rig, IDS.guildB), beforeDm = noteRows(rig, null);
      const overview = await read(rig, "overview");
      assert.deepEqual([overview.notes_kept, overview.people_kept], [3, 2]);
      const people = await read(rig, "people");
      assert.deepEqual(people.rows.map((row: { id: string; notes: number }) => [row.id, row.notes]).sort(), [[IDS.bo, 2], [IDS.cy, 1]]);
      assert.equal((await read(rig, "person", { member: IDS.bo })).notes, 2);
      ok(await act(rig, "forget", { scope: "person", member: IDS.bo, count: 2 }));
      assert.deepEqual(noteRows(rig, IDS.guildB), beforeB); assert.deepEqual(noteRows(rig, null), beforeDm);
      ok(await act(rig, "forget", { scope: "server", count: 1 }));
      assert.deepEqual(noteRows(rig, IDS.guildA), []);
      assert.deepEqual(noteRows(rig, IDS.guildB), beforeB); assert.deepEqual(noteRows(rig, null), beforeDm);
    } finally { rig.close(); }
  });

  test("an empty server id cannot use any handler to reach DMs", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      const before = snapshot(rig);
      const settings = [IDS.guildA, IDS.guildB].map(guild => storedSettings(rig, guild));
      const runs = rig.runs.length;
      for (const [op, handlers] of [["data", DATA], ["method", [...METHODS, ["forget", { scope: "server", count: 1 }]]]] as const) {
        for (const [name, args] of handlers) {
          assert.throws(() => rig.page(op, `character_${name}`, args, { guild: "" }), /the call's server is malformed/, `${op} ${name}`);
        }
      }
      assert.equal(rig.runs.length, runs, "the host refuses before running bot code");
      assert.deepEqual(snapshot(rig), before);
      assert.deepEqual([IDS.guildA, IDS.guildB].map(guild => storedSettings(rig, guild)), settings);
    } finally { rig.close(); }
  });

  test("all inputs exclude caller identity and every handler requires only Manage Server", options, async () => {
    const rig = await characterRig(storage);
    try {
      const identity = /^(guild|server|user|actor|caller|viewer|rights|preview|permissions?|owner|manager|admin(istrator)?)(_?id)?$/i;
      for (const group of [dashboardUi.data!, dashboardUi.methods!]) for (const [name, handler] of Object.entries(group)) {
        assert.deepEqual(handler.needs, ["manageServer"], name);
        const properties = handler.input?.type === "object" ? handler.input.properties ?? {} : {};
        assert.deepEqual(Object.keys(properties).filter(key => identity.test(key)), [], name);
      }
      const ui = rig.version.manifest.ui!;
      assert.deepEqual(Object.keys(ui.data).sort(), ["character_overview", "character_people", "character_person"]);
      assert.deepEqual(Object.keys(ui.methods).sort(), ["character_forget", "character_set"]);
      for (const group of [ui.data, ui.methods]) for (const handler of Object.values(group)) assert.equal(handler.access, "guildAdmin");
    } finally { rig.close(); }
  });

  test("impossible arguments are rejected or bounded without changing anything", options, async () => {
    const rig = await characterRig(storage);
    try {
      await seed(rig);
      for (let n = 0; n < 60; n++) notes(rig, IDS.guildA, String(310000000000000000n + BigInt(n)), ["A counted note"], Date.now() + n);
      const before = snapshot(rig);
      schemaRefused(await rig.page("data", "character_people", { show: "everyone" }));
      for (const args of [{ scope: "all", count: 0 }, { scope: "server", count: -1 }]) schemaRefused(await act(rig, "forget", args));
      const longMember = await act(rig, "forget", { scope: "person", character_member: "not-a-member-id".repeat(2) });
      schemaRefused(longMember);
      assert.match(longMember.outcome.error ?? "", /^The method's args: \$/);
      refused(await act(rig, "forget", { scope: "person", character_member: "abc" }), PAGE.reload);
      schemaRefused(await act(rig, "set", { nonexistent: true }));
      const bounded = await read(rig, "people", { page: 0, limit: 1000 });
      assert.equal(bounded.rows.length, 50); assert.equal(bounded.total, 61);
      assert.deepEqual(bounded, await read(rig, "people", { page: 1, limit: 50 }));
      for (const q of ["", "Bo", IDS.bo, `<@!${IDS.bo}>`, "7".repeat(100) + "' or 1=1 --".repeat(30), 0, false, null, [], {}]) {
        schemaRefused(await rig.page("data", "character_people", { q }));
      }
      assert.deepEqual(snapshot(rig), before);
      assert.deepEqual(storedSettings(rig), {});
    } finally { rig.close(); }
  });
});
