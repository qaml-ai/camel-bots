// Shared by the four Welcome page suites. Each test gets a real bundled bot and its own database.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem, PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import type { ChannelInfo, CommandPermission } from "../src/types.ts";
import { IDS, TemplateRig, type PagePerson, type Run } from "./template-harness.ts";

const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const options = { skip, timeout: 300_000 };
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
export const DAY = 86_400_000;
export const markup = /<@|<#|<t:|<\/|<a?:|\b\d{15,}\b|[\u202a-\u202e\u2066-\u2069]/u;
export type Args = Record<string, unknown>;
export const card = { part: "card", title: "Hello {name}!", message: "Make yourself at home.", welcome_color: 0x234567 };
export const guide = { start_text: "Start in {server}.", welcome_guide: [{ channel: IDS.general, note: "Chat here." }], welcome_rules: [{ text: "Be kind." }], discord_page: "none" };

// The recording host starts with no channel list. Give both entry points the same two servers.
// Keep Discord's per-user permissions (and the rig's refusal injection) for channels in that list.
export function discord(t: TestContext, systemChannel: string | null = IDS.general, permissions = new Map<string, CommandPermission[]>()) {
  const host = RecordingDiscordHost.prototype;
  const getServer = host.getServer, memberPermissions = host.memberPermissions;
  const channels = (guild: string | null) => guild === IDS.guildA ? [IDS.general, IDS.levels] : [IDS.otherGeneral];
  t.mock.method(host, "getServer", async function (this: RecordingDiscordHost, guild: string | null) {
    const server = await getServer.call(this, guild);
    return { ...server, name: server.id === IDS.guildA ? "Guild A" : "Guild B", members: 300,
      systemChannel: server.id === IDS.guildA ? systemChannel : IDS.otherGeneral };
  });
  t.mock.method(host, "listChannels", async (guild: string): Promise<ChannelInfo[]> => channels(guild).map((id, position) => ({
    id, guild, name: position ? "levels" : "general", type: "text", position, topic: null, category: null, slowmode: 0, nsfw: false, overwrites: [],
  })));
  t.mock.method(host, "memberPermissions", function (this: RecordingDiscordHost, guild: string, user: string, channel: string | null) {
    if (channel) assert.ok(channels(guild).some(id => id === channel), "permission check is in the selected server");
    return permissions.get(`${guild}:${user}:${channel ?? ""}`) ?? memberPermissions.call(this, guild, user, null);
  });
}

export async function welcomeFiles({ dm, storage }: { dm?: boolean; storage?: "bot" | "server" } = {}) {
  const build = await assembleTemplate(["welcome"]);
  const files = { ...build.files };
  if (storage) files["bot.ts"] = botTs(build.modules, true, storage);
  if (dm) {
    const path = "lib/welcome/config.ts", flag = "export const WELCOME_DM: boolean = false;";
    assert.ok(files[path]!.includes(flag));
    files[path] = files[path]!.replace(flag, "export const WELCOME_DM: boolean = true;");
  }
  return files;
}

export async function open(t: TestContext, from: string[] | Record<string, string> = ["welcome"], migrate = true) {
  const rig = await TemplateRig.start(from, pool);
  t.after(() => rig.close());
  if (migrate) ok(await rig.command("help"));
  return rig;
}
export function ok(run: Run) {
  assert.equal(run.outcome.ok, true, run.outcome.error ?? run.logs.join("\n"));
}
export function plain(sentence: unknown): asserts sentence is string {
  assert.ok(typeof sentence === "string", "expected a message for the caller");
  assert.match(sentence, /\p{L}/u, "a sentence for the person");
  assert.doesNotMatch(sentence, markup);
}
export function done(run: Run, expected?: string) {
  ok(run);
  const words = (run.outcome.result as { done: string }).done;
  plain(words);
  if (expected !== undefined) assert.equal(words, expected);
  assert.ok(!run.calls.some(call => call.method === "dm"), "a dashboard method may not DM");
  return words;
}
export function refused(run: Run, expected: string) {
  assert.equal(run.outcome.ok, false, JSON.stringify(run.outcome.result));
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  plain(run.outcome.error);
  assert.equal(run.outcome.error, expected);
  assert.deepEqual(run.actions, []);
  assert.ok(!run.calls.some(call => call.method === "dm"));
}
export async function read(rig: TemplateRig, short: string, args: Args = {}, who: PagePerson = "owner") {
  const name = `welcome_${short}`;
  const run = await rig.pageAs(who, "data", name, args);
  ok(run);
  assert.ok(JSON.stringify(run.outcome.result).length <= PAGE_LIMITS.resultCharacters, name);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[name]!.output!, run.outcome.result, Infinity), null, name);
  return run.outcome.result as Record<string, any>;
}
export const act = (rig: TemplateRig, short: string, args: Args, who: PagePerson = "owner") =>
  rig.pageAs(who, "method", `welcome_${short}`, args);

export function settings(rig: TemplateRig, guild: string = IDS.guildA): Record<string, any> {
  return JSON.parse(rig.queryIn<{ value: string }>(guild, "select value from core_settings where guild = ? and module = 'welcome'", guild)[0]?.value ?? "{}");
}
export function setWelcome(rig: TemplateRig, values: Args, guild: string = IDS.guildA) {
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'welcome', ?) on conflict (guild, module) do update set value = excluded.value",
    guild, JSON.stringify({ ...settings(rig, guild), ...values }));
}
export function state(rig: TemplateRig, guild: string = IDS.guildA): Record<string, any> {
  return JSON.parse(rig.queryIn<{ data: string }>(guild, "select data from welcome_state where guild_id = ?", guild)[0]?.data ?? "{}");
}
export function hiddenJoin(rig: TemplateRig, guild: string = IDS.guildA, user: string = IDS.cy) {
  const at = Date.now() - 60_000;
  rig.execIn(guild, "insert into welcome_joins (guild_id, user_id, joined_at, name, state, welcomed_at) values (?, ?, ?, 'Cy', 'hidden', ?)", guild, user, at, at);
}
export function snapshot(rig: TemplateRig, guild: string = IDS.guildA) {
  const welcome = ["welcome_joins", "welcome_state", "welcome_cards", "welcome_log"].map(table =>
    rig.queryIn(guild, `select * from ${table} where guild_id = ? order by rowid`, guild));
  const core = ["core_settings", "core_cooldowns", "core_timers", "core_queue", "core_problems"].map(table =>
    rig.queryIn(guild, `select * from ${table} where guild = ? and module = 'welcome' order by rowid`, guild));
  return [...welcome, ...core];
}
