// The page's two doors: camel's rights for reads, fresh Discord permissions for presses.
import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { dashboardUi } from "../templates/lib/logs/dashboard.ts";
import { IDS, PAGE_PEOPLE, type Run } from "./template-harness.ts";
import { A, B, DAY, F, LOG, act, deleted, message, ok, read, rigWith, setModule, settingsRow, skip, snowflake, stateOf } from "./templates-logs-rig.ts";

const options = { skip, timeout: 180_000 };
const methods = [
  ["settings", { action: "switch", key: "logDeletes", on: false }],
  ["post", { action: "test" }],
] as const;
function refused(run: Run, words: string, reads: string[]) {
  assert.equal(run.outcome.ok, false);
  assert.equal(run.outcome.reason, "refused");
  assert.equal(run.outcome.error, words);
  assert.deepEqual([run.sql, run.actions], [[], []]);
  assert.deepEqual(run.calls.map(call => call.method), reads);
}
function turnedAway(run: Run) {
  assert.equal(run.outcome.ok, false);
  assert.equal(run.outcome.reason, "request");
  assert.match(run.outcome.error ?? "", /server managers only/);
  assert.deepEqual([run.sql, run.calls, run.actions], [[], [], []]);
}

for (const storage of ["bot", "server"] as const) describe(`logs page permissions: ${storage} storage`, () => {
  async function start() {
    const { files, modules } = await assembleTemplate(["logs"]);
    files["bot.ts"] = botTs(modules, true, storage);
    return rigWith(files);
  }

  for (const who of ["owner", "manager"] as const) test(`${who} reads the server and uses both methods with fresh Manage Server permissions`, options, async () => {
    const rig = await start();
    try {
      assert.equal((await read(rig, {}, who)).logChannel, LOG);
      for (const [method, args] of methods) {
        const run = await act(rig, method, args, who);
        ok(run);
        assert.equal(run.calls.filter(call => call.method === "memberPermissions").length, 1);
        // The server and the person pressing, for the whole server (no channel).
        assert.deepEqual(run.calls.find(call => call.method === "memberPermissions")!.args, [IDS.guildA, PAGE_PEOPLE[who].user.id, null]);
      }
      assert.equal(settingsRow(rig).logDeletes, false);
    } finally { rig.close(); }
  });

  for (const who of ["staff", "member"] as const) test(`${who} is turned away from the read and both methods before bot code runs`, options, async () => {
    const rig = await start();
    try {
      const before = stateOf(rig);
      turnedAway(await rig.pageAs(who, "data", "logs_overview"));
      for (const [method, args] of methods) turnedAway(await act(rig, method, args, who));
      assert.deepEqual(stateOf(rig), before);
    } finally { rig.close(); }
  });

  test("an editor outside the server reads with owner rights but both methods require server membership", options, async () => {
    const rig = await start();
    try {
      assert.equal((await read(rig, {}, "editor")).logChannel, LOG);
      const before = stateOf(rig);
      for (const [method, args] of methods) refused(await act(rig, method, args, "editor"), "Only people in Guild A can use this.", ["memberPermissions"]);
      assert.deepEqual(stateOf(rig), before);
    } finally { rig.close(); }
  });

  test("a timed-out manager still reads but both methods give camel's timed-out words and write nothing", options, async () => {
    const rig = await start();
    const host = RecordingDiscordHost.prototype as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
    const real = host.fetchMember!;
    host.fetchMember = async function (...args: unknown[]) {
      const member = await real.apply(this, args);
      return args[1] === IDS.bo ? { ...(member as object), timedOutUntil: Date.now() + 3_600_000 } : member;
    };
    try {
      rig.inServer.set(`${IDS.guildA}:${IDS.bo}`, ["view", "history"]);
      assert.equal((await read(rig, {}, "manager")).logChannel, LOG);
      const before = stateOf(rig);
      for (const [method, args] of methods) refused(await act(rig, method, args, "manager"), "You're timed out in this server, so you can't do that until it ends.", ["memberPermissions", "fetchMember"]);
      assert.deepEqual(stateOf(rig), before);
    } finally { host.fetchMember = real; rig.close(); }
  });

  test("server B reads and saves only its own settings and posts its test only in B's channel", options, async () => {
    const rig = await start();
    try {
      ok(await rig.command("help", {}, { guild: IDS.guildB }));
      setModule(rig, "logs", { logChannel: B, logDeletes: false, logSkip: [IDS.otherGeneral] }, IDS.guildB);
      for (let i = 0; i < 2; i++) {
        const id = snowflake();
        ok(await message(rig, `Server A's message ${i + 1}.`, { id }));
        ok(await deleted(rig, [id]));
      }
      ok(await rig.member("join", { guild: IDS.guildB, user: { id: snowflake(2 * DAY), name: "Kit" } }));
      // Server A's test starts only A's minute: B's test below still posts.
      ok(await act(rig, "post", { action: "test" }));
      const before = stateOf(rig);
      const other = await read(rig, {}, "otherServer");
      assert.deepEqual([other.logChannel, other.logDeletes, other.logSkip, other.waiting], [B, false, [IDS.otherGeneral], 1]);
      ok(await act(rig, "settings", { action: "save", group: "log", logs_logChannel: F }, "otherServer"));
      assert.equal(settingsRow(rig, IDS.guildB).logChannel, F);
      assert.equal((await read(rig, {}, "otherServer")).logChannel, F);
      const posted = await act(rig, "post", { action: "test" }, "otherServer");
      ok(posted);
      assert.deepEqual(posted.calls.filter(call => call.method === "send").map(call => call.args[0]), [F]);
      assert.deepEqual(stateOf(rig), before, "server A is untouched");
      assert.equal((await read(rig)).logChannel, LOG);
      assert.equal((await read(rig)).logDeletes, true);
      assert.equal((await read(rig)).waiting, 2);
    } finally { rig.close(); }
  });

  test("without public-link role consent both methods say permissions cannot be checked and write nothing", options, async () => {
    const rig = await start();
    try {
      rig.refusals.set(`memberPermissions:${IDS.bo}`, "This server hasn't allowed Logs bot to manage roles. Its link is off, so nobody can allow it there for now.");
      const before = stateOf(rig);
      for (const [method, args] of methods) refused(await act(rig, method, args, "manager"), "The bot can't check your permissions in this server.", ["memberPermissions"]);
      assert.deepEqual(stateOf(rig), before);
      assert.equal((await read(rig, {}, "manager")).logDeletes, true);
    } finally { rig.close(); }
  });

  test("no input accepts a server or person and every handler needs exactly Manage Server", options, async () => {
    const rig = await start();
    try {
      for (const entries of [dashboardUi.data!, dashboardUi.methods!]) for (const entry of Object.values(entries)) assert.deepEqual(entry.needs, ["manageServer"]);
      const ui = rig.version.manifest.ui!;
      assert.deepEqual(Object.keys(ui.data), ["logs_overview"]);
      assert.deepEqual(Object.keys(ui.methods).sort(), ["logs_post", "logs_settings"]);
      const fields = (schema: unknown): string[] => {
        if (!schema || typeof schema !== "object") return [];
        const { properties, items } = schema as { properties?: Record<string, unknown>; items?: unknown };
        return [...Object.entries(properties ?? {}).flatMap(([key, value]) => [key, ...fields(value)]), ...fields(items)];
      };
      for (const entry of [...Object.values(ui.data), ...Object.values(ui.methods)]) {
        assert.equal(entry.access, "guildAdmin");
        assert.deepEqual(fields(entry.input).filter(key => /^(guild|server|user|person|actor|caller|viewer|rights|permissions?|owner|manager|preview)(_?id)?$/i.test(key)), []);
      }
      assert.deepEqual(fields(ui.data.logs_overview!.input), []);
      for (const extra of [{ guild: IDS.guildB }, { guild_id: IDS.guildB }, { user: IDS.ada }, { user_id: IDS.ada }]) {
        for (const [op, name, args] of [["data", "logs_overview", {}], ...methods.map(([name, args]) => ["method", `logs_${name}`, args] as const)] as const) {
          const run = await rig.pageAs("owner", op, name, { ...args, ...extra });
          assert.equal(run.outcome.reason, "request");
          assert.match(run.outcome.error ?? "", /no such field/);
          assert.deepEqual([run.sql, run.calls, run.actions], [[], [], []]);
        }
      }
    } finally { rig.close(); }
  });
});
