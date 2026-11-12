// Shared character page fixtures: both storage layouts, cheap table creation and a realistic server that a web mock
// can seed too. Notes are written as the character writes them; no AI or Discord history is needed to seed a page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { BotEvent } from "../src/types.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { BOT, IDS, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";
import { DAY, utcDay } from "../templates/lib/character/store.ts";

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
export const characterRig = async (storage: Storage, changes: Array<[string, string]> = []) => TemplateRig.start(await characterFiles(storage, changes), pool);

let nextId = 790000000000000000n;
export const send = (rig: TemplateRig, event: Record<string, unknown>) =>
  (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as BotEvent);
export const dm = (rig: TemplateRig, content = "mochi, hello", user = { id: IDS.bo as string, name: "Bo" }) =>
  send(rig, { kind: "message", guild: null, channel: DM, user, message: { id: String(++nextId), content, mentionsBot: true } });
export async function ready(rig: TemplateRig, guild: string = IDS.guildA): Promise<void> {
  ok(await rig.command("memories", {}, { guild, channel: guild === IDS.guildB ? IDS.otherGeneral : IDS.general }));
}
export async function readyDms(rig: TemplateRig): Promise<void> {
  ok(await send(rig, { kind: "interaction", guild: null, channel: DM, user: { id: IDS.bo, name: "Bo" },
    customId: "character:mem", interaction: { id: String(++nextId), token: "rig" },
  }));
}

/** DMs live in shared storage on server bots, but in the sole database on legacy bots. */
export const place = (rig: TemplateRig, guild: string | null) => guild || (rig.version.manifest.storage === "server" ? null : IDS.guildA);
export function notes(rig: TemplateRig, guild: string | null, user: string, texts: readonly string[], at = Date.now()): void {
  for (const [n, text] of texts.entries()) rig.execIn(place(rig, guild),
    "insert into character_notes (guild_id, user_id, id, text, at) values (?, ?, ?, ?, ?)", guild ?? "", user, n + 1, text, at + n);
}
export type PersonFields = { first_at: number; last_at: number; days: number; memory_off: number; notes_rev: number };
export function person(rig: TemplateRig, guild: string | null, user: string, fields: Partial<PersonFields> = {}): void {
  const now = Date.now(), row = { first_at: now - DAY, last_at: now, days: 1, memory_off: 0, notes_rev: 0, ...fields };
  rig.execIn(place(rig, guild), `insert into character_people (guild_id, user_id, first_at, last_at, days, last_day, memory_off, notes_rev)
    values (?, ?, ?, ?, ?, ?, ?, ?)`, guild ?? "", user, row.first_at, row.last_at, row.days, utcDay(row.last_at), row.memory_off, row.notes_rev);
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

const FACTS = [
  "Has a corgi named Biscuit", "Learning bass guitar", "Calls the cat 'Professor'", "Night shift nurse, chats after 2am",
  "Collects postcards from seaside towns", "Grows tomatoes on the balcony", "Practising Spanish before a trip",
  "Makes cinnamon rolls on Sundays", "Plays goalkeeper on a local team", "Favourite game is Stardew Valley",
  "Working on a knitted scarf", "Takes the train to college", "Likes jasmine tea", "Wants to learn pottery",
  "Volunteers at the animal shelter", "Reads science fiction on the bus", "Keeps a sketchbook of birds",
  "Building a small model railway", "Enjoys rainy walks", "Learning to cook lentil soup", "Has two younger sisters",
  "Keeps houseplants by the kitchen window", "Prefers co-op games", "Sings in a community choir", "Learning chess openings",
];
export type SeededPerson = { id: string; texts: string[]; noted: number; first_at?: number; last_at?: number; days?: number; memory_off: boolean };

/** Twelve regulars, one of them remembered through voice only. Returned facts also drive the privacy assertions. */
export async function seedRichServer(rig: TemplateRig, guild: string = IDS.guildA) {
  await ready(rig, guild);
  const now = Date.now(), counts = [25, 8, 4, 12, 1, 6, 3, 9, 2, 5, 7, 4];
  const ages = [5 / 1440, 40 / 1440, 2 / 24, 1, 2, 3, 5, 8, 14, 21, 28];
  const days = [140, 60, 24, 38, 1, 15, 12, 8, 21, 4, 2];
  const people: SeededPerson[] = counts.map((count, n) => {
    const id = String(300000000000000002n + BigInt(n));
    const texts = Array.from({ length: count }, (_, i) => FACTS[(i + n) % FACTS.length]!);
    const noted = now - (n === 11 ? 20 * 60_000 : ages[n]! * DAY);
    return { id, texts, noted, memory_off: n === 3, ...(n === 11 ? {} : { first_at: now - (days[n]! + 30) * DAY, last_at: noted, days: days[n]! }) };
  });
  for (const row of people) {
    notes(rig, guild, row.id, row.texts, row.noted);
    if (row.days !== undefined) person(rig, guild, row.id, { first_at: row.first_at!, last_at: row.last_at!, days: row.days, memory_off: Number(row.memory_off) });
  }
  rig.execIn(guild, "insert into character_servers (guild_id, day, replies) values (?, ?, 312) on conflict (guild_id) do update set day = excluded.day, replies = excluded.replies", guild, utcDay(now));
  return { now, people, ids: people.map(row => row.id), notes: counts.reduce((n, count) => n + count, 0),
    peopleKept: people.length, peopleWeek: people.filter(row => (row.last_at ?? 0) > now - 7 * DAY).length,
    off: people[3]!, voice: people[11]!, texts: people.flatMap(row => row.texts),
  };
}
