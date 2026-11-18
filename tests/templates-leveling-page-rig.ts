// What the leveling dashboard's tests share (tests/templates-leveling-page*.test.ts): the pool, a rig in either storage
// mode, the server's roles as the module's role checks read them, a bot member, and reading a page call's answer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { GuildRole } from "../src/types.ts";
import { IDS, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

export type Storage = "bot" | "server";
export type Answer = Record<string, any>;

/**
 * A leveling bot (or leveling beside other modules), with its page, in one storage mode. The page keeps a 3-second gap
 * between one person's XP changes, reward changes and Check reward roles (core's cooldown, PRESS_GAP_MS); these tests
 * press back to back, so each method call starts as if those seconds had passed, unless `gap` keeps it (the gap's own
 * test, in -page-acts).
 */
export async function rigWith(storage: Storage = "server", ids: string[] = ["leveling"], options: { gap?: boolean } = {}): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(ids);
  const rig = await TemplateRig.start({ ...files, "bot.ts": botTs(modules, true, storage) }, pool);
  if (options.gap) return rig;
  const page = rig.page.bind(rig);
  rig.page = (op, name, args, as) => {
    // Before core's first event there is no gap to clear (no table yet).
    if (op === "method") for (const guild of [IDS.guildA, IDS.guildB]) {
      if (rig.queryIn(guild, "select 1 from sqlite_master where name = 'core_cooldowns'").length) rig.execIn(guild, "delete from core_cooldowns where module = 'leveling'");
    }
    return page(op, name, args, as);
  };
  return rig;
}

const role = (id: string, name: string, position: number, extra: Partial<GuildRole> = {}): GuildRole =>
  ({ id, name, position, color: 0, managed: false, permissions: [], mentionable: false, hoist: false, ...extra });
/**
 * The server's roles beside the test server's own (the bot's role is at 10): rewards to pick, a bot's own role, one
 * with staff powers, one above Bo's (Bo holds `Helper`, at 6), and one above the bot's.
 */
export const ROLES = {
  bronze: role(IDS.roleA, "Bronze", 3), silver: role(IDS.roleB, "Silver", 4), gold: role(IDS.roleC, "Gold", 5),
  helper: role("400000000000000021", "Helper", 6), high: role("400000000000000022", "Above Helper", 7),
  managed: role("400000000000000023", "Some Bot", 8, { managed: true }), powers: role("400000000000000024", "Mods", 2, { permissions: ["kick"] }),
  green: role("400000000000000025", "Green", 1),
  top: role("400000000000000026", "Above the bot", 11),
} as const;
/** People the host answers as bots, and people it says aren't in the server. */
export const BOTS = new Set<string>(), ABSENT = new Set<string>();
/** The test people's names, as Discord's member read gives them (the host's own is "user <id>"). */
export const NAMES: Record<string, string> = { [IDS.ada]: "Ada", [IDS.bo]: "Bo", [IDS.cy]: "Cy" };
const host = RecordingDiscordHost.prototype;
const originalRoles = host.listRoles, originalMember = host.fetchMember;
host.listRoles = async function (guild) { return [...await originalRoles.call(this, guild), ...Object.values(ROLES)]; };
host.fetchMember = async function (guild, user) {
  if (ABSENT.has(user)) return null as never;
  const found = await originalMember.call(this, guild, user);
  const named = NAMES[user] ? { ...found, name: NAMES[user] } : found;
  return BOTS.has(user) ? { ...named, bot: true } : named;
};
test.after(() => { host.listRoles = originalRoles; host.fetchMember = originalMember; });

/** A page data handler's answer, as one of the people. */
export async function read(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `leveling_${name}`, args, as);
  assert.equal(run.outcome.ok, true, `${name} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);
  return run.outcome.result as Answer;
}

/** A method's done words, as one of the people. */
export async function act(rig: TemplateRig, name: string, args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}): Promise<{ run: Run; done: string }> {
  const run = await rig.pageAs(who, "method", `leveling_${name}`, args, as);
  assert.equal(run.outcome.ok, true, `${name} ${JSON.stringify(args)}: ${run.outcome.reason}: ${run.outcome.error}\n${run.logs.join("\n")}`);
  return { run, done: (run.outcome.result as { done: string }).done };
}

export type SettingsForm = "earning" | "messages";
/** What a settings form opened with (`was`), as the page binds it: its part of leveling_admin's `was`, read as that person. */
export async function openedWith(rig: TemplateRig, form: SettingsForm, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
  return (await read(rig, "admin", { view: "settings" }, who, as)).was[form];
}

/** A settings form saved as the page sends it: its fields, and what it opened with in a tab opened just now. */
export async function save(rig: TemplateRig, form: SettingsForm, fields: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}) {
  return act(rig, "settings", { what: form, was: await openedWith(rig, form, who, as), ...fields }, who, as);
}

/** The bot's own no, in exactly these words, with nothing done in Discord. */
export function refused(run: Run, words: string) {
  assert.equal(run.outcome.ok, false, `it went through: ${JSON.stringify(run.outcome.result)}`);
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  assert.equal(run.outcome.error, words);
  assert.deepEqual(run.actions, []);
}

/** Every text inside a value. */
export function strings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(strings);
  if (value && typeof value === "object") return Object.values(value).flatMap(strings);
  return [];
}

/** Words a page shows: no Discord markup, no bare id, nothing empty. */
export function plainWords(text: string, what: string) {
  assert.ok(text.trim() !== "", `${what}: empty`);
  assert.doesNotMatch(text, /<@|<#|<t:|<\/|\*\*|`/, `${what}: Discord markup in "${text}"`);
  assert.doesNotMatch(text, /\d{15,}/, `${what}: an id in "${text}"`);
}

/** The role changes a run asked of Discord: "+role @user" and "-role @user". */
export const roleCalls = (run: Run) => run.calls.filter(call => call.method === "addRole" || call.method === "removeRole")
  .map(call => `${call.method === "addRole" ? "+" : "-"}${call.args[2]} ${call.args[1]}`);

/** Leveling's rows in a server, all of them: what a refused call leaves as it was. */
export const stateOf = (rig: TemplateRig, guild: string = IDS.guildA) => JSON.stringify([
  rig.queryIn(guild, "select * from leveling_members where guild_id = ? order by user_id", guild),
  rig.queryIn(guild, "select * from leveling_rewards where guild_id = ? order by level", guild),
  rig.queryIn(guild, "select * from core_settings where guild = ? order by module", guild),
  rig.queryIn(guild, "select module, kind, key from core_timers where guild = ? order by module, kind, key", guild),
]);
