// Events dashboard fixtures. Only the small seed uses cards; large histories use the same stored row shape.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { jsonValueProblem, PAGE_LIMITS } from "../src/shared/bot-ui.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { SqlValue } from "../src/types.ts";
import type { EventRow, Rsvp } from "../templates/lib/events/store.ts";
import { nextRepeat, zonedParts } from "../templates/lib/core/time.ts";
import { components, IDS, lastMessage, PAGE_PEOPLE, TemplateRig, textOf, type PageAs, type PagePerson, type Person, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());
export const G = IDS.guildA, OTHER = IDS.guildB, HERE = IDS.general, NY = "America/New_York";
export const MINUTE = 60_000, HOUR = 60 * MINUTE, DAY = 24 * HOUR;
export const ADA = PAGE_PEOPLE.owner.user, BO = PAGE_PEOPLE.manager.user, CY = PAGE_PEOPLE.member.user;
export const DEE = PAGE_PEOPLE.staff.user;
export const ELI = { id: "300000000000000007", name: "Eli" }, FAY = { id: "300000000000000008", name: "Fay" };
export const channelId = (n: number) => `200000000000001${String(n).padStart(3, "0")}`;
// A page call's preview host knows none of the rig's channels (#general included) and refuses an id it doesn't know,
// which the module reads as "can't see it". Answer for the server as a whole instead: channel-specific words come from
// the harness (rig.refusals and rig.inServer, applied before this runs).
const permissionRead = RecordingDiscordHost.prototype.memberPermissions;
RecordingDiscordHost.prototype.memberPermissions = function (guild, user) { return permissionRead.call(this, guild, user, null); };
// ...and lists none of its channels, so core.checkSettingIn would refuse every channel a test saves. List the ones the
// events tests use (the fixture channels and channelId(1..60)) as the server's text channels, for the test server only.
const channelsRead = RecordingDiscordHost.prototype.listChannels;
const LISTED = [HERE, IDS.levels, IDS.spam, ...Array.from({ length: 60 }, (_, n) => channelId(n + 1))];
RecordingDiscordHost.prototype.listChannels = async function (guild) {
  const server = String(guild ?? G);
  return server !== G ? [] : LISTED.map((id, position) => ({ id, guild: server, name: `c${position}`, type: "text" as const, topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }));
};
test.after(() => { RecordingDiscordHost.prototype.listChannels = channelsRead; });
// The preview host names only the event's own person ("user <id>" for anyone else): give the fixture people their names.
const fetchRead = RecordingDiscordHost.prototype.fetchMember;
RecordingDiscordHost.prototype.fetchMember = async function (guild, user) {
  const found = await fetchRead.call(this, guild, user);
  const known = [ADA, BO, CY, DEE, ELI, FAY].find(person => person.id === user);
  return known ? { ...found, name: known.name } : found;
};
test.after(() => { RecordingDiscordHost.prototype.fetchMember = fetchRead; });
test.after(() => { RecordingDiscordHost.prototype.memberPermissions = permissionRead; });
export type Storage = "bot" | "server";
export type Args = Record<string, unknown>;
export type Answer = Record<string, any>;
export interface Reply { run: Run; result: Answer | undefined; refusal: string | undefined }

export function ok(run: Run): void {
  assert.equal(run.outcome.ok, true, `${run.outcome.reason ?? ""}: ${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
}
export function answered(reply: Reply): Answer { ok(reply.run); assert.ok(reply.result); return reply.result; }
export function refused(reply: Reply, words: string): void {
  assert.deepEqual([reply.run.outcome.ok, reply.run.outcome.reason, reply.refusal], [false, "refused", words]);
  assert.deepEqual(reply.run.actions, []);
}
export function atDoor(reply: Reply): void {
  assert.deepEqual([reply.run.outcome.ok, reply.run.outcome.reason], [false, "request"], reply.refusal);
  assert.deepEqual([reply.run.sql, reply.run.calls, reply.run.actions], [[], [], []]);
}
export const sends = (run: Run) => run.actions.filter((a): a is Extract<typeof a, { type: "send" }> => a.type === "send");
export const edits = (run: Run) => run.actions.filter((a): a is Extract<typeof a, { type: "edit" }> => a.type === "edit");
export const says = (run: Run) => textOf(lastMessage(run));
export function readOnly(run: Run): void {
  assert.deepEqual(run.actions, []);
  for (const sql of run.sql) assert.match(sql.trim(), /^(select|with)\b/i, sql);
}
export function plainWords(text: string): void {
  assert.ok(text.trim().length > 0 && text.length <= 200, text);
  assert.doesNotMatch(text, /<@|<#|<t:|<\/|\d{15,}/);
  assert.match(text, /[.!?]$/);
  for (const sentence of text.trim().split(/(?<=[.!?])\s+/)) assert.match(sentence, /[\p{L}\p{N}]/u, text);
}
async function request(rig: TemplateRig, op: "data" | "method", short: string, args: Args, who: PagePerson, as: PageAs): Promise<Reply> {
  const name = `events_${short}`, run = await rig.pageAs(who, op, name, args, as);
  if (run.outcome.ok) {
    const handler = (op === "data" ? rig.version.manifest.ui!.data : rig.version.manifest.ui!.methods)[name]!;
    assert.equal(jsonValueProblem(handler.output!, run.outcome.result, Number.MAX_SAFE_INTEGER), null, `${name}: output schema`);
    // The host counts characters of JSON, not bytes (src/runtime/run.ts).
    assert.ok(JSON.stringify(run.outcome.result).length <= PAGE_LIMITS.resultCharacters, `${name}: result is over ${PAGE_LIMITS.resultCharacters} characters`);
  }
  // Covers the permission and scale files too; platform request diagnostics are not the module's page sentences.
  if (op === "method" && run.outcome.ok) plainWords((run.outcome.result as { done: string }).done);
  if (run.outcome.reason === "refused") plainWords(run.outcome.error!);
  if (op === "data") readOnly(run);
  return { run, result: run.outcome.ok ? run.outcome.result as Answer : undefined, refusal: run.outcome.error };
}
export const read = (rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner", as: PageAs = {}) => request(rig, "data", name, args, who, as);
export const call = (rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner", as: PageAs = {}) => request(rig, "method", name, args, who, as);
export const data = async (rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner", as: PageAs = {}) => answered(await read(rig, name, args, who, as));

/** Observe emits through another module, without replacing any event handler. */
export async function start(storage: Storage = "bot", initialize = true): Promise<TemplateRig> {
  const { files, modules } = await assembleTemplate(["events"]);
  files["lib/probe/index.ts"] = `import { defineModule } from "../core/index.ts";
export default defineModule({ id: "probe", title: "Probe", migrations: ["create table events_probe (id integer primary key, guild text, event integer, user text, name text, title text)", "create table events_settings_seen (id integer primary key, guild text, keys text)"], on: {
  "events:going": async (data, ctx) => { await ctx.sql.exec("insert into events_probe (guild, event, user, name, title) values (?, ?, ?, ?, ?)", data.guild, data.event, data.user, data.name, data.title); }
}, settingsChanged: async (guild, keys, ctx) => { await ctx.sql.exec("insert into events_settings_seen (guild, keys) values (?, ?)", guild, JSON.stringify(keys)); } });`;
  files["bot.ts"] = botTs([...modules, "probe"], true, storage);
  const rig = await TemplateRig.start(files, pool);
  try { if (initialize) await init(rig); return rig; } catch (error) { rig.close(); throw error; }
}
export async function init(rig: TemplateRig, guild: string = G): Promise<void> {
  ok(await rig.command("help", {}, { guild }));
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify({ timezone: NY }));
  // PAGE_PEOPLE names action permissions only. Add normal channel permissions explicitly for visible-member tests.
  rig.inServer.set(`${guild}:${CY.id}`, ["view", "send", "history"]);
  rig.inServer.set(`${guild}:${BO.id}`, ["manageServer", "view", "send", "history"]);
  rig.inServer.set(`${guild}:${DEE.id}`, ["manageMessages", "view", "send", "history"]);
}
export const future = () => nextRepeat({ kind: "daily", time: "12:00" }, Date.now() + 7 * DAY, NY);
export const friday = () => nextRepeat({ kind: "weekly", days: [5], time: "20:00" }, Date.now() + 7 * DAY, NY);
export const iso = (at: number) => new Date(at).toISOString().slice(0, 16) + "Z";
export function typedTime(at: number, length = 2 * HOUR): string {
  const p = zonedParts(at, NY), pad = (n: number) => String(n).padStart(2, "0");
  // Explicit am/pm: the planner deliberately reads an unqualified 10 or 11 as evening.
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${p.hour % 12 || 12}:${pad(p.minute)}${p.hour < 12 ? "am" : "pm"} for ${length / MINUTE}m`;
}

/** plan's modal, preview, then its actual Post it button. */
export async function plan(rig: TemplateRig, fields: Record<string, string>, user: Person = ADA, guild: string = G) {
  const preview = await rig.click("plan", { guild, user, modal: "events-event", fields: { title: "", when: "", where: "", details: "", spots: "", ...fields } });
  ok(preview);
  const button = components(lastMessage(preview)).find(c => /^events:e:\d+:post$/.test(String(c.customId)));
  assert.ok(button, says(preview));
  const posted = await rig.click(String(button.customId), { guild, user, messageId: rig.lastMessageId(preview) });
  ok(posted);
  return { preview, posted, card: sends(posted)[0]?.id };
}
export const event = (rig: TemplateRig, id = 1, guild: string = G) => rig.queryIn<EventRow>(guild, "select * from events_events where guild_id = ? and id = ?", guild, id)[0]!;
export const press = (rig: TemplateRig, id: number, status: string, user: Person = CY) => rig.click(`events:g:${id}:${status}`, { user, messageId: event(rig, id).message_id!, channel: event(rig, id).channel_id });
export async function step(rig: TemplateRig, id = 1): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'events' and key = ?", Date.now() - 1, String(id));
  const run = await rig.schedule("core:timer"); ok(run); return run;
}
export async function drain(rig: TemplateRig): Promise<Run[]> {
  const runs: Run[] = [];
  for (let n = 0; n < 100 && rig.query("select id from core_queue").length; n++) {
    rig.exec("delete from core_lanes");
    rig.exec("update core_queue set not_before = 0");
    rig.exec("update core_timers set due = 0 where module = 'core' and kind = 'queue'");
    const run = await rig.schedule("core:timer"); ok(run); runs.push(run);
  }
  assert.equal(rig.query("select id from core_queue").length, 0, "queue drained");
  return runs;
}

export function insertEvent(rig: TemplateRig, id: number, patch: Partial<EventRow> = {}, guild: string = G): EventRow {
  const at = patch.starts_at ?? future() + id * HOUR, end = patch.ends_at ?? at + 2 * HOUR, now = Date.now();
  const state = patch.state ?? "scheduled";
  const nextStep = state === "scheduled" ? "r1" : state === "live" ? "end" : null;
  const row: EventRow = {
    guild_id: guild, id, channel_id: HERE, home_channel_id: HERE, message_id: String(800000000000000000n + BigInt(id)),
    host_id: ADA.id, host_name: ADA.name, title: `Game ${id}`, details: "", place: "", starts_at: at, ends_at: end,
    zone: NY, spots: null, remind: "30m", rule: null, series_id: id, series_at: null, series_zone: null, series_len: null,
    next_step: nextStep, next_at: nextStep === "r1" ? at - 30 * MINUTE : nextStep === "end" ? end : null, state, card_gone: 0, ping_role: 0, next_id: null,
    created_at: now, updated_at: now, ...patch,
  };
  const keys = Object.keys(row);
  rig.execIn(guild, `insert into events_events (${keys.join(", ")}) values (${keys.map(() => "?").join(", ")})`, ...Object.values(row) as SqlValue[]);
  return row;
}
export function signup(rig: TemplateRig, id: number, person: Person, status: Rsvp["status"], at: number, guild: string = G): void {
  rig.execIn(guild, "insert into events_rsvps (guild_id, event_id, user_id, name, status, at, went) values (?, ?, ?, ?, ?, ?, ?)", guild, id, person.id, person.name, status, at, status === "going" ? 1 : 0);
}
export function patch(rig: TemplateRig, id: number, values: Partial<EventRow>, guild: string = G): void {
  rig.execIn(guild, `update events_events set ${Object.keys(values).map(k => `${k} = ?`).join(", ")} where guild_id = ? and id = ?`, ...Object.values(values) as SqlValue[], guild, id);
}
export const rule = (at: number, days = [5]) => JSON.stringify({ kind: "weekly", time: "20:00", days, anchor: at });
export const saveArgs = (at: number, extra: Args = {}): Args => ({ title: "Game night", events_start: iso(at), events_length: 2 * HOUR, events_channel: HERE, ...extra });

/** One live card with all answers; spare capacity, full, unlimited, live, paused and deleted cards; a recent history. */
export async function seed(storage: Storage = "bot") {
  const rig = await start(storage), at = friday(), now = Date.now();
  try {
    const made = await plan(rig, { title: "Friday raid", when: typedTime(at), where: "The lounge", details: "Bring snacks", spots: "2" });
    assert.ok(made.card);
    patch(rig, 1, { rule: rule(at) });
    for (const person of [ADA, BO, DEE, CY]) ok(await press(rig, 1, "going", person));
    ok(await press(rig, 1, "maybe", ELI)); ok(await press(rig, 1, "no", FAY));
    // Stable queue order even if the runtime answers two presses within the same millisecond.
    for (const [index, person] of [ADA, BO, DEE, CY, ELI, FAY].entries()) rig.exec("update events_rsvps set at = ? where event_id = 1 and user_id = ?", now - HOUR + index, person.id);
    insertEvent(rig, 2, { title: "Empty", starts_at: at + HOUR, ends_at: at + 3 * HOUR, spots: 3 });
    insertEvent(rig, 3, { title: "Room", starts_at: at + 2 * HOUR, ends_at: at + 4 * HOUR, spots: 3 });
    signup(rig, 3, CY, "going", now - HOUR);
    insertEvent(rig, 4, { title: "Full", starts_at: at + 3 * HOUR, ends_at: at + 5 * HOUR, spots: 1 });
    signup(rig, 4, BO, "going", now - HOUR); signup(rig, 4, CY, "maybe", now - HOUR + 1);
    insertEvent(rig, 5, { title: "Live", state: "live", starts_at: now - HOUR, ends_at: now + HOUR });
    signup(rig, 5, ADA, "going", now - HOUR); signup(rig, 5, CY, "no", now - HOUR + 1);
    insertEvent(rig, 6, { title: "Paused raid", state: "paused", message_id: null, starts_at: at + 4 * HOUR, ends_at: at + 6 * HOUR, rule: rule(at) });
    insertEvent(rig, 7, { title: "Missing card", card_gone: 1, starts_at: at + 5 * HOUR, ends_at: at + 7 * HOUR });
    for (const [id, title, state, age] of [[8, "50%_off \\ raid", "ended", DAY], [9, "Cancelled raid", "cancelled", 2 * DAY], [10, "Old raid", "ended", 31 * DAY]] as const) {
      insertEvent(rig, id, { title, state, starts_at: now - age - 2 * HOUR, ends_at: now - age, next_step: null, next_at: null });
    }
    return { rig, at, now };
  } catch (error) { rig.close(); throw error; }
}

/** The key-value rows, or none while the database has no such table yet. */
function kv(rig: TemplateRig, guild: string): unknown[] {
  try { return rig.queryIn(guild, "select * from kv order by key"); } catch { return []; }
}
/** Durable state, including queued work and emits, must survive a refusal unchanged. */
export function state(rig: TemplateRig, guild: string = G): string {
  const tables = [["events_events", "guild_id", "id"], ["events_rsvps", "guild_id", "event_id, user_id"],
    ["events_checks", "guild_id", "channel_id"], ["events_drafts", "guild_id", "user_id, kind"], ["core_settings", "guild", "module"], ["core_queue", "guild", "id"],
    ["core_timers", "guild", "module, kind, key"], ["core_cooldowns", "guild", "module, name, user_id"], ["core_problems", "guild", "module, purpose"],
    ["events_probe", "guild", "event, user"], ["events_settings_seen", "guild", "keys"]];
  return JSON.stringify([...tables.map(([table, column, order]) => rig.queryIn(guild, `select * from ${table} where ${column} = ? order by ${order}`, guild)), kv(rig, guild)]);
}
