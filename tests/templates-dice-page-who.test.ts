// The same page permissions and server boundaries in legacy bot storage and separate server stores.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { IDS, PAGE_PEOPLE, type Run, type TemplateRig } from "./template-harness.ts";
import { DATA, METHODS, NO_PLAYERS, NO_ROLLS, NOTHING, diceRig, done, kvOf, kvRows, ok, read, reply, savedVersionOf, seedRig, type Overview } from "./templates-dice-page-rig.ts";
import { COPY, PAGE } from "../templates/lib/dice/copy.ts";
import { dashboardUi } from "../templates/lib/dice/dashboard.ts";
import { readSaved } from "../templates/lib/dice/store.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
const options = { skip, timeout: 300_000 };
/** The three methods as the page sends them: Save with the version of the list as it is now. */
const actsFor = async (rig: TemplateRig, guild: string = IDS.guildA): Promise<Array<[string, Record<string, unknown>]>> => [
  ["save", { dice_rolls: [{ name: "fireball", dice: "8d6" }], version: await savedVersionOf(rig, guild) }], ["try", { dice_roll: "d20" }], ["clear", {}]];
const words = { manage: "You need Manage Server in this server to do that.", notIn: "Only people in Guild A can use this.", cantCheck: "The bot can't check your permissions in this server." };

function turnedAway(run: Run) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.calls, run.sql, run.actions], [false, "request", [], [], []]);
}

function refused(run: Run, text: string) {
  assert.deepEqual([run.outcome.ok, run.outcome.reason, run.outcome.error], [false, "refused", text]);
  assert.deepEqual([run.sql, run.actions], [[], []]);
}

function inputFields(schema: unknown): string[] {
  if (!schema || typeof schema !== "object") return [];
  const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
  return [...Object.entries(properties ?? {}).flatMap(([name, child]) => [name, ...inputFields(child)]), ...inputFields(items)];
}

for (const storage of ["bot", "server"] as const) describe(`dice page permissions: ${storage} storage`, () => {
  for (const who of ["owner", "manager"] as const) test(`${who} reads without Discord and runs all three methods with one permission read each`, options, async () => {
    const rig = await diceRig(undefined, storage, pool);
    try {
      const seed = await seedRig(rig);
      for (const name of DATA) await read(rig, name, {}, who);
      assert.equal((await read<Overview>(rig, "overview", {}, who)).saved_count, seed.saved.length);
      for (const [name, args] of await actsFor(rig)) {
        const run = await rig.pageAs(who, "method", `dice_${name}`, args), text = done(rig, name, run);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
        assert.deepEqual(run.calls[0]!.args.slice(0, 2), [IDS.guildA, PAGE_PEOPLE[who].user.id]);
        if (name === "save") assert.equal(text, PAGE.saved(1));
        else if (name === "clear") assert.equal(text, PAGE.cleared);
        else assert.match(text, /^You rolled a d20 and got \d+\.( Natural 20!| Ouch, a 1\.)?$/);
      }
    } finally { rig.close(); }
  });

  for (const who of ["staff", "member"] as const) test(`${who} cannot read or act; even stale manager rights do not grant Manage Server`, options, async () => {
    const rig = await diceRig(undefined, storage, pool);
    try {
      await seedRig(rig);
      const before = kvRows(rig);
      for (const name of DATA) turnedAway(await rig.pageAs(who, "data", `dice_${name}`));
      for (const [name, args] of await actsFor(rig)) {
        // Camel's current rights gate runs before core. Stale manager rights exercise core's fresh Discord check.
        turnedAway(await rig.pageAs(who, "method", `dice_${name}`, args));
        const run = await rig.pageAs(who, "method", `dice_${name}`, args, { rights: "manager" });
        refused(run, words.manage);
        assert.deepEqual(run.calls.map(call => call.method), who === "member" ? ["memberPermissions", "fetchMember"] : ["memberPermissions"]);
      }
      assert.deepEqual(kvRows(rig), before);
    } finally { rig.close(); }
  });

  test("an editor outside the server cannot run any method", options, async () => {
    const rig = await diceRig(undefined, storage, pool);
    try {
      await seedRig(rig);
      const before = kvRows(rig);
      for (const [name, args] of await actsFor(rig)) {
        const run = await rig.pageAs("editor", "method", `dice_${name}`, args);
        refused(run, words.notIn);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
      }
      assert.deepEqual(kvRows(rig), before);
    } finally { rig.close(); }
  });

  test("a manager whose permission read throws the host's consent refusal gets the page's full words", options, async () => {
    const rig = await diceRig(undefined, storage, pool);
    try {
      await seedRig(rig);
      const before = kvRows(rig);
      rig.refusals.set(`memberPermissions:${IDS.bo}`, "This server hasn't allowed Dice bot to manage roles. Its link is off, so nobody can allow it there for now.");
      for (const [name, args] of await actsFor(rig)) {
        const run = await rig.pageAs("manager", "method", `dice_${name}`, args);
        refused(run, words.cantCheck);
        assert.deepEqual(run.calls.map(call => call.method), ["memberPermissions"]);
      }
      assert.deepEqual(kvRows(rig), before);
    } finally { rig.close(); }
  });

  test("guild B sees and changes only its own saved rolls, history and players", options, async () => {
    const rig = await diceRig(undefined, storage, pool);
    try {
      await seedRig(rig);
      const before = kvRows(rig).filter(row => row.key.includes(`:${IDS.guildA}`)), savedA = await readSaved(kvOf(rig), IDS.guildA);
      ok(await rig.command("fun pick", { options: "a, b" }, { guild: IDS.guildB, channel: IDS.otherGeneral }));
      assert.deepEqual(await read(rig, "overview", {}, "otherServer"), NOTHING);
      assert.deepEqual(await read(rig, "rolls", {}, "otherServer"), NO_ROLLS); assert.deepEqual(await read(rig, "people", {}, "otherServer"), NO_PLAYERS);
      const absent = await rig.command("fun roll", { dice: "fireball" }, { guild: IDS.guildB, channel: IDS.otherGeneral, user: PAGE_PEOPLE.otherServer.user });
      assert.deepEqual(reply(absent), { content: COPY.cantRoll("fireball"), ephemeral: true });
      const save = await rig.pageAs("otherServer", "method", "dice_save", { dice_rolls: [{ name: "frostbolt", dice: "2d8" }], version: await savedVersionOf(rig, IDS.guildB) });
      assert.equal(done(rig, "save", save), "Saved 1 roll.");
      assert.deepEqual(await readSaved(kvOf(rig), IDS.guildA), savedA);
      const rowsB = kvRows(rig, IDS.guildB);
      assert.deepEqual(rowsB.filter(row => row.key === `dice:saved:${IDS.guildB}`).map(row => JSON.parse(row.value).rolls.map((roll: SavedName) => [roll.name, roll.by])), [[["frostbolt", PAGE_PEOPLE.otherServer.user.id]]]);
      if (storage === "server") assert.equal(kvRows(rig).some(row => row.key.includes(`:${IDS.guildB}`)), false);
      else assert.ok(kvRows(rig).some(row => row.key === `dice:saved:${IDS.guildB}`));
      ok(await rig.command("fun roll", { dice: "frostbolt" }, { guild: IDS.guildB, channel: IDS.otherGeneral }));
      const clear = await rig.pageAs("otherServer", "method", "dice_clear");
      assert.equal(done(rig, "clear", clear), PAGE.cleared);
      assert.deepEqual(kvRows(rig).filter(row => row.key.includes(`:${IDS.guildA}`)), before);
      assert.deepEqual(await read(rig, "rolls", {}, "otherServer"), NO_ROLLS);
      assert.equal((await read<Overview>(rig, "overview", {}, "otherServer")).saved_count, 1);
    } finally { rig.close(); }
  });

  test("inputs never name the server or caller, every handler needs only Manage Server, and dice requests no role capability", options, async () => {
    const rig = await diceRig(undefined, storage, pool);
    try {
      const ui = rig.version.manifest.ui!;
      assert.deepEqual(Object.keys(ui.data).sort(), DATA.map(name => `dice_${name}`).sort());
      assert.deepEqual(Object.keys(ui.methods).sort(), METHODS.map(name => `dice_${name}`).sort());
      const expected: Record<string, string[]> = { dice_overview: [], dice_rolls: ["limit", "page", "q", "show"], dice_people: ["limit", "page", "q"],
        dice_save: ["dice", "dice_rolls", "name", "note", "version"], dice_try: ["dice_roll"], dice_clear: [] };
      for (const entries of [ui.data, ui.methods]) for (const [name, spec] of Object.entries(entries)) {
        assert.equal(spec.access, "guildAdmin");
        const fields = inputFields(spec.input).sort();
        assert.deepEqual(fields, expected[name]);
        assert.deepEqual(fields.filter(name => /^(guild|server|user|actor|caller|viewer|rights|preview|permissions?|owner|manager|admin(istrator)?)(_?id)?$/i.test(name)), []);
        if (spec.input) assert.equal((spec.input as { additionalProperties?: boolean }).additionalProperties, false);
      }
      for (const entries of [dashboardUi.data!, dashboardUi.methods!]) for (const entry of Object.values(entries)) assert.deepEqual(entry.needs, ["manageServer"]);
      assert.notEqual(rig.version.manifest.roles, true);
      assert.notEqual(rig.version.manifest.moderation, true);
      for (const name of DATA) turnedAway(await rig.pageAs("owner", "data", `dice_${name}`, { guild: IDS.guildB }));
      for (const [name, args] of await actsFor(rig)) turnedAway(await rig.pageAs("owner", "method", `dice_${name}`, { ...args, user: IDS.bo }));
    } finally { rig.close(); }
  });
});

type SavedName = { name: string; by: string };
