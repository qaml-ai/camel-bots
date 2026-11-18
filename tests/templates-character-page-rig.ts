// Shared character page fixtures: both storage layouts, the rig's pool, and the reads and presses the page tests make.
// The seeded server itself is templates-character-page-seed.ts (no pool of its own), which the replay mock shares.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { IDS, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
import { freshId, listServerChannels, place, send } from "./templates-character-page-seed.ts";

export { notes, person, place, ready, seedRichServer, send, SEED_NAMES, type PersonFields, type SeededPerson } from "./templates-character-page-seed.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
export const options = { skip, timeout: 300_000 };
export type Storage = "bot" | "server";
export type Answer = Record<string, any>;
export const UNKNOWN = "399999999999999999";
export const DM = "500000000000000001";
export function ok(run: Run): void { assert.equal(run.outcome.ok, true, `${run.outcome.reason}: ${run.outcome.error}`); }

export async function characterFiles(storage: Storage, configChanges: Array<[string, string]> = []): Promise<Record<string, string>> {
  const { files, modules } = await assembleTemplate(["character"]);
  let config = files["lib/character/config.ts"]!;
  for (const [from, to] of configChanges) {
    assert.ok(config.includes(from), `config.ts contains ${from}`);
    config = config.replace(from, to);
  }
  return { ...files, "lib/character/config.ts": config, "bot.ts": botTs(modules, true, storage) };
}
let restoreChannels: (() => void) | undefined;
test.after(() => restoreChannels?.());
export const characterRig = async (storage: Storage, changes: Array<[string, string]> = []) => {
  restoreChannels ??= listServerChannels();
  return TemplateRig.start(await characterFiles(storage, changes), pool);
};

export const dm = (rig: TemplateRig, content = "mochi, hello", user = { id: IDS.bo as string, name: "Bo" }) =>
  send(rig, { kind: "message", guild: null, channel: DM, user, message: { id: freshId(), content, mentionsBot: true } });
export async function readyDms(rig: TemplateRig): Promise<void> {
  ok(await send(rig, { kind: "interaction", guild: null, channel: DM, user: { id: IDS.bo, name: "Bo" },
    customId: "character:mem", interaction: { id: freshId(), token: "rig" },
  }));
}

export const noteRows = (rig: TemplateRig, guild: string | null) => rig.queryIn<{ user_id: string; id: number; text: string }>(place(rig, guild),
  "select user_id, id, text from character_notes where guild_id = ? order by user_id, id", guild ?? "");
export const revisions = (rig: TemplateRig, guild: string | null) => rig.queryIn<{ user_id: string; notes_rev: number; memory_off: number }>(place(rig, guild),
  "select user_id, notes_rev, memory_off from character_people where guild_id = ? order by user_id", guild ?? "");
export const storedSettings = (rig: TemplateRig, guild: string = IDS.guildA) => {
  const row = rig.queryIn<{ value: string }>(guild, "select value from core_settings where guild = ? and module = 'character'", guild)[0];
  return row ? JSON.parse(row.value) as Answer : {};
};
export function setStored(rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA): void {
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'character', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
}

export async function read(rig: TemplateRig, name: string, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `character_${name}`, args, as);
  ok(run);
  assert.deepEqual(run.calls, [], `${name}: reads make no Discord call`);
  assert.equal(jsonValueProblem(rig.version.manifest.ui!.data[`character_${name}`]!.output!, run.outcome.result), null, name);
  return run.outcome.result as Answer;
}
export const act = (rig: TemplateRig, name: string, args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}) =>
  rig.pageAs(who, "method", `character_${name}`, args, as);
