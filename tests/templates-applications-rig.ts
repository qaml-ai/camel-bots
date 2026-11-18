// Applications' card and page fixtures. All state changes go through TemplateRig.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { DecisionItem } from "../src/types.ts";
import { IDS, TemplateRig, textOf, type PagePerson, type PageAs, type Person, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: process.env.NODE_TEST_CONTEXT && !skip ? 1 : 0 });
// The picture replay imports the seed outside node:test, with a pool of its own.
if (process.env.NODE_TEST_CONTEXT) test.after(() => pool.close());

export const DAY = 86_400_000;
export const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
export const dee: Person = { id: "300000000000000004", name: "Dee" };
export const G = IDS.guildA;
export const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error} ${run.logs.join(" | ")}`);
const notes = (run: Run) => run.actions.flatMap(action => (action.type === "discord" ? [action.note] : []));
/** Everything a run said (replies, sends, edits), joined. */
export const said = (run: Run) => run.actions.map(action => ("message" in action ? textOf(action.message) : "")).join("\n");
const sentTo = (run: Run, channel: string) => run.actions.filter(action => action.type === "send" && action.channel === channel);
const sentId = (run: Run, channel: string) => {
  const sent = sentTo(run, channel)[0];
  assert.ok(sent?.type === "send", `nothing sent to ${channel}: ${said(run)}`);
  return sent.id;
};
function made(run: Run, what: "thread" | "channel"): string {
  const found = run.actions.find(action => action.type === "discord" && action.note.startsWith(`Made a private ${what}`));
  assert.ok(found?.type === "discord" && found.id, `no ${what} made: ${notes(run).join(" | ")} ${said(run)}`);
  return found.id;
}
export type Row = Record<string, any>;
export const appRow = (rig: TemplateRig, number = 1): Row => rig.query("select * from applications_apps where guild_id = ? and number = ?", G, number)[0]!;
export const setModule = (rig: TemplateRig, module: string, values: Record<string, unknown>) =>
  rig.exec("insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", G, module, JSON.stringify(values));

/** Run the timers of `kind` now (only those: the rest stay in the future). */
export async function fire(rig: TemplateRig, kind: string): Promise<Run> {
  rig.exec("update core_timers set due = ? where module = 'applications' and kind = ?", Date.now() - 1_000, kind);
  rig.alarms.set("core:timer", Date.now());
  const run = await rig.alarm();
  assert.ok(run);
  return run;
}

/** ctx.decide answering by question: `pick(id, state)` or the defaults (no flags, notAnswer 0.01, scores 2, overall 3). */
export function decideWith(rig: TemplateRig, pick: (id: string, state: unknown) => number | undefined = () => undefined, asked: DecisionItem[] = []) {
  rig.decide = async request => {
    const one = (item: DecisionItem) => {
      asked.push(item);
      return {
        answers: Object.fromEntries(Object.entries(item.questions).map(([id, question]) => [id, question.type === "score"
          ? { type: "score" as const, score: pick(id, item.state) ?? (id === "overall" ? 3 : 2), confidence: 0.9, probabilities: [] }
          : { type: "noul" as const, noul: pick(id, item.state) ?? 0.01 }])),
      };
    };
    return "items" in request ? { results: request.items.map(one) } : one(request);
  };
  return asked;
}

/** A server with the panel posted by `poster` in #general: the rig, the panel's id, the review channel the bot made. */
export async function server(options: { staffRole?: boolean; giveRole?: boolean; poster?: Person; files?: Record<string, string> } = {}) {
  const rig = await TemplateRig.start(options.files ?? ["applications"], pool);
  return postServer(rig, options);
}

export async function postServer(rig: TemplateRig, options: { staffRole?: boolean; giveRole?: boolean; poster?: Person } = {}) {
  ok(await rig.message("hello")); // the first event makes the tables
  rig.roles.set(IDS.cy, new Set([IDS.roleA]));
  if (options.staffRole !== false) setModule(rig, "core", { staffRoles: [IDS.roleA] });
  if (options.giveRole !== false) rig.exec("insert into applications_positions (guild_id, id, give_roles, min_account_days) values (?, 'staff', ?, 7)", G, JSON.stringify([IDS.roleB]));
  decideWith(rig);
  rig.ai = async () => ({ text: "Bo has run a server before and is free most evenings. He answers calmly." });
  const posted = await rig.command("apply post-panel", {}, { user: options.poster ?? ada, permissions: ["manageServer"] });
  ok(posted);
  const review = made(posted, "channel");
  return { rig, posted, panel: sentId(posted, IDS.general), review };
}

export async function apply(rig: TemplateRig, panel: string, user: Person = bo, position = "staff") {
  rig.exec("delete from core_cooldowns");
  const run = await rig.click(`applications:apply:${position}`, { messageId: panel, user });
  ok(run);
  return { run, thread: made(run, "thread") };
}

const say = (rig: TemplateRig, thread: string, text: string, user: Person = bo, options: { replyTo?: string } = {}) => rig.message(text, { channel: thread, user, ...options });

/** The Staff preset's answers, typed (the picks as their words): question 8 (optional) is left for Skip. */
export const STAFF_ANSWERS = [
  "I love this community and want to help", "I ran a small server for a year and helped people there every week.", "7 to 15", "UTC+2",
  "I warn them first, then time them out if it goes on, and tell the other staff.", "I move it to a ticket, stay neutral and calm everyone down.", "Yes",
];

/** Bo answers every Staff question and skips the last: the check card is up. */
export async function answerAll(rig: TemplateRig, thread: string, user: Person = bo, number = 1): Promise<Run> {
  for (const text of STAFF_ANSWERS) ok(await say(rig, thread, text, user));
  const run = await rig.click(`applications:skip:${number}:7`, { channel: thread, user });
  ok(run);
  return run;
}

export async function sendIt(rig: TemplateRig, thread: string, user: Person = bo, number = 1): Promise<Run> {
  const run = await rig.click(`applications:send:${number}`, { messageId: appRow(rig, number).check_message_id, channel: thread, user });
  ok(run);
  return run;
}

/** Bo applied for Staff and sent it: the card is in the review channel. */
export async function sentApplication(options: Parameters<typeof server>[0] = {}) {
  const made = await server(options);
  const { thread } = await apply(made.rig, made.panel);
  await answerAll(made.rig, thread);
  const send = await sendIt(made.rig, thread);
  return { ...made, thread, send, card: appRow(made.rig).review_message_id as string };
}

/** A review card's button or form, by a reviewer (Cy by default). */
export const onCard = (rig: TemplateRig, review: string, card: string, customId: string, user: Person = cy, form: { modal?: string; fields?: Record<string, string> } = {}) =>
  rig.click(customId, { messageId: card, channel: review, user, ...form });

export type Args = Record<string, unknown>;
export const MODERATOR = "100000000000000011", MEMBER = "100000000000000012";
export const OTHER_ROLE = "400000000000000011";
export const pageAs = (rig: TemplateRig, person: PagePerson, op: "data" | "method", name: string, args: Args = {}, as: PageAs = {}) =>
  rig.pageAs(person, op, "applications_" + name, args, as);

export async function read(rig: TemplateRig, name: string, args: Args = {}, person: PagePerson = "owner", as: PageAs = {}): Promise<Row> {
  const run = await pageAs(rig, person, "data", name, args, as);
  ok(run);
  return run.outcome.result as Row;
}

// A Discord id belongs in a typed id field. All other strings are displayed words, including nested rows.
export const MARKUP = /<@|<#|<t:|<\/|\d{15,}|(?:^|\s)[.!?]+(?:\s|$)/;
const idFields = new Set(["id", "user_id", "decided_by", "channel", "review_channel", "thread_id", "message_id", "review_message_id",
  "reviewChannel", "announceChannel", "pingRole", "reviewerRoles", "blockedRoles", "review_in", "gives", "takes", "needs", "reviewers", "panel_channel", "panel_message"]);
export function sweep(value: unknown, field = ""): void {
  if (typeof value === "string") {
    if (idFields.has(field) && /^\d{15,21}$/.test(value)) return;
    // The avatar URL is rendered as an image and may contain the member's id.
    if (field === "avatar" && /^https:\/\/cdn\.discordapp\.com\/(avatars\/\d+\/[\w.]+|embed\/avatars\/\d+\.png)$/.test(value)) return;
    assert.doesNotMatch(value, MARKUP, field);
  } else if (Array.isArray(value)) {
    for (const item of value) sweep(item, field);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) sweep(item, key);
  }
}

export function refused(run: Run): string {
  assert.equal(run.outcome.ok, false, JSON.stringify(run.outcome.result));
  assert.equal(run.outcome.reason, "refused", run.outcome.error);
  const words = run.outcome.error ?? "";
  assert.ok(words.trim() && words.length <= 200 && /[.!?]$/.test(words), words);
  sweep(words);
  assert.deepEqual(run.actions, []);
  return words;
}

export function doneOf(run: Run): string {
  ok(run);
  const answer = run.outcome.result as { done: string };
  assert.deepEqual(Object.keys(answer), ["done"]);
  assert.ok(answer.done.trim());
  sweep(answer);
  return answer.done;
}

// The recording host forgets created channels between events. Give the pickers a persistent,
// guild-specific directory. TestContext restores both methods after the test.
export function discordDirectory(t: TestContext, reviews: string[] = []) {
  const host = RecordingDiscordHost.prototype;
  const roles = host.listRoles;
  t.mock.method(host, "listChannels", async (guild: string) =>
    (guild === IDS.guildB ? [IDS.otherGeneral] : [IDS.general, IDS.levels, IDS.spam, ...reviews]).map((id, i) => ({
      id, guild, name: ["general", "welcome", "applications"][i] ?? "staff-applications", type: "text",
      topic: null, category: null, slowmode: 0, nsfw: false, position: i, overwrites: [],
    })));
  t.mock.method(host, "listRoles", async function(this: RecordingDiscordHost, guild: string) {
    const all = await roles.call(this, guild);
    return guild === IDS.guildB ? [...all.filter(r => r.id === guild), { ...all[0]!, id: OTHER_ROLE, name: "Guild B helpers" }]
      : [...all, { ...all[0]!, id: IDS.roleC, name: "Integration", managed: true }];
  });
}

const cursors = new WeakMap<TemplateRig, number>();

/** Capture a small real-event fixture once and restore it between cases on the same rig. */
export function checkpoint(rig: TemplateRig) {
  const tables = ["positions", "apps", "answers", "votes", "notes", "pings", "panels", "state"].map(t => "applications_" + t)
    .concat(["core_settings", "core_timers", "core_queue", "core_problems", "core_cooldowns", "core_lanes", "core_state", "core_failures"]);
  const stored = tables.map(table => ({ table, rows: rig.query("select * from " + table) }));
  const runCount = rig.runs.length;
  const roles = new Map([...rig.roles].map(([user, ids]) => [user, [...ids]] as const));
  const permissions = new Map(rig.inServer), alarms = new Map(rig.alarms), botRole = rig.botRole;
  return () => {
    for (const { table, rows } of stored) {
      rig.exec("delete from " + table);
      for (const row of rows) {
        const values = Object.values(row);
        rig.exec(`insert into ${table} values (${values.map(() => "?").join(",")})`, ...values);
      }
    }
    rig.roles.clear();
    for (const [user, ids] of roles) rig.roles.set(user, new Set(ids));
    rig.inServer.clear();
    for (const [key, held] of permissions) rig.inServer.set(key, held);
    rig.alarms.clear();
    for (const [key, due] of alarms) rig.alarms.set(key, due);
    rig.refuse.clear();
    rig.refuseRoles.clear();
    rig.refusals.clear();
    rig.botRole = botRole;
    rig.runs.length = runCount;
    cursors.set(rig, runCount);
  };
}

export async function twin<T extends { rig: TemplateRig }>(setup: () => Promise<T>) {
  const card = await setup();
  try {
    const page = await setup();
    for (const side of [card, page]) cursors.set(side.rig, side.rig.runs.length);
    return { card, page, close() { card.rig.close(); page.rig.close(); } };
  } catch (error) { card.rig.close(); throw error; }
}

// Public effects since the last comparison. A private builder/settings reply has no web counterpart.
// Name each made channel, thread and sent message by creation order, even after a record is forgotten.
function effects(rig: TemplateRig) {
  const ids = new Map<string, string>(), replies = new Set<string>();
  let objects = 0, messages = 0;
  for (const run of rig.runs) for (const act of run.actions) {
    if (act.type === "discord" && act.id && act.name && !ids.has(act.id)) ids.set(act.id, "object-" + ++objects);
    if (act.type === "send") ids.set(act.id, "post-" + ++messages);
    if (act.type === "reply" && act.message.ephemeral) replies.add(act.id);
  }
  const normalize = (s: string) => s.replace(/\d{15,21}/g, id => ids.get(id) ?? id);
  const actions: string[][] = [];
  for (const run of rig.runs.slice(cursors.get(rig) ?? 0)) for (const act of run.actions) {
    if (act.type === "send") actions.push(["send", normalize(act.channel)]);
    if ((act.type === "edit" || act.type === "delete") && !replies.has(act.messageId)) actions.push([act.type, normalize(act.channel), normalize(act.messageId)]);
    if (act.type === "discord") actions.push(["discord", normalize(act.note), normalize(act.channel ?? "")]);
  }
  const rows = (sql: string) => JSON.parse(normalize(JSON.stringify(rig.query(sql))));
  const apps = rows(`select number, position_id, user_id, status, decided_by, reason, reapply_at, reopened_by,
    given_roles, taken_roles, failed_roles, outcome, ai, review_channel, review_message_id, announce_channel,
    announce_message_id, pinged, reminded from applications_apps order by number`);
  const positions = rows("select id,open,removed,give_roles,take_roles,required_roles,reviewer_roles,review_channel,min_account_days,min_member_days,sort,custom,based_on from applications_positions order by id");
  const settings = rig.query<{ module: string; value: string }>("select module,value from core_settings order by module")
    .map(r => [r.module, JSON.parse(normalize(r.value))]);
  return {
    apps, positions, settings, actions,
    votes: rows("select number,user_id,vote from applications_votes order by number,user_id"),
    notes: rows("select number,id,user_id,text from applications_notes order by number,id"),
    pings: rows("select user_id from applications_pings order by user_id"),
    answers: rows("select number,question_id,text from applications_answers order by number,question_id"),
    queued: rows("select kind,data from core_queue order by id"),
  };
}

export function compare(cardRig: TemplateRig, pageRig: TemplateRig) {
  assert.deepEqual(effects(pageRig), effects(cardRig));
  for (const rig of [cardRig, pageRig]) cursors.set(rig, rig.runs.length);
}

export function guildState(rig: TemplateRig, guild: string = G) {
  const tables = ["positions", "apps", "answers", "votes", "notes", "pings", "panels", "state"];
  return [...tables.map(table => rig.queryIn(guild, `select * from applications_${table} where guild_id = ? order by rowid`, guild)),
  ...["settings", "timers", "queue", "problems", "cooldowns"].map(table => rig.queryIn(guild, `select * from core_${table} where guild = ? order by rowid`, guild))];
}
