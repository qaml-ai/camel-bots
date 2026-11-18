// Verification dashboard tests and the replay seed run the same code as the Discord cards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import { MISS_BREAK_MS, RAID_NEW_ACCOUNT_MS, TEXT } from "../templates/lib/verification/config.ts";
import type { BotEvent, DecisionItem, GuildMember, SqlValue } from "../src/types.ts";
import { BOT, IDS, components, lastMessage, TemplateRig, textOf, type PagePerson, type Person, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: 0 });

export const HOUR = 3_600_000, DAY = 86_400_000, MINUTE = 60_000;
/** #general holds the panel (setup runs there), #levels is the staff channel, #spam the log channel. */
export const VERIFY = IDS.general, STAFF = IDS.levels, LOGS = IDS.spam;
type User = Person & { avatar?: string };
export const ada: User = { id: IDS.ada, name: "Ada", avatar: "https://cdn.discordapp.com/avatars/300000000000000001/a.png" };
export const bo: User = { id: IDS.bo, name: "Bo", avatar: "https://cdn.discordapp.com/avatars/300000000000000002/a.png" };
export const cy: User = { id: IDS.cy, name: "Cy", avatar: "https://cdn.discordapp.com/avatars/300000000000000003/a.png" };

/** Discord puts the account's creation time in the high bits. The sequence distinguishes accounts of the same age. */
let serial = 0;
const EPOCH = 1_420_070_400_000;
export function account(days: number, name: string, n = ++serial, now = Date.now()): User {
  const id = String((BigInt(Math.floor(now - days * DAY - EPOCH)) << 22n) | BigInt(n));
  NAMES.set(id, name);
  return { id, name, avatar: "https://cdn.discordapp.com/avatars/1/a.png" };
}
// What fetchMember says of someone's join time (the rig's is always 30 days ago), or null: not in the server.
export const JOINED = new Map<string, number | null>();
export const TIMED_OUT = new Map<string, number>();
const NAMES = new Map<string, string>();
const fetchMember = RecordingDiscordHost.prototype.fetchMember;
/** The host as BotHost types it: fetchMember says null for someone not in the server (the rig's always finds them). */
const host: { fetchMember(guild: string, user: string): Promise<GuildMember | null> } = RecordingDiscordHost.prototype;
host.fetchMember = async function (this: RecordingDiscordHost, guild: string, user: string) {
  const joined = JOINED.get(user);
  if (joined === null) return null;
  const member = await fetchMember.call(this, guild, user);
  return { ...member, name: NAMES.get(user) ?? member.name, ...(TIMED_OUT.has(user) ? { timedOutUntil: TIMED_OUT.get(user) } : {}),
    ...(joined === undefined ? {} : { joinedAt: joined }) };
};
// The harness lets a bot post to #verify. With CHANNELS its setup also reads the channel's existing overwrites.
const getChannel = RecordingDiscordHost.prototype.getChannel;
const verifyChannel: typeof getChannel = async function (this: RecordingDiscordHost, channel) {
  if (channel !== VERIFY) return getChannel.call(this, channel);
  return { id: channel, guild: A, name: "verify", type: "text", position: 0, category: null, topic: null, slowmode: 0, nsfw: false, overwrites: [] };
};
export const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
export const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
const replies = (run: Run) => run.actions.filter(action => action.type === "reply") as Array<{ id: string; message: unknown }>;
/** What a run answered: its last reply, else the last card it showed (sent or edited in place). */
export const answer = (run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  return textOf(reply && "message" in reply ? reply.message : lastMessage(run));
};
const replyId = (run: Run) => {
  const reply = replies(run)[0];
  assert.ok(reply, `nothing was replied: ${answer(run)}`);
  return reply.id;
};
/** The id of the message a run showed: its reply, else the card it edited in place. */
export const shown = (rig: TemplateRig, run: Run) => {
  const reply = [...run.actions].reverse().find(action => action.type === "reply");
  if (reply) return reply.id;
  const edit = [...run.actions].reverse().find(action => action.type === "edit");
  return edit ? edit.messageId : rig.lastMessageId(run);
};

/** Open Deny all from the pending list, then use the confirmation's own cutoff when pressing Yes. */
export async function askDenyAll(rig: TemplateRig) {
  const list = await rig.command("verify pending");
  ok(list);
  assert.ok(components(lastMessage(list)).some(c => c.customId === "verification:pend:all"));
  const ask = await rig.click("verification:pend:all", { messageId: shown(rig, list) });
  ok(ask);
  return ask;
}
export function denyAllYes(ask: Run) {
  const yes = components(lastMessage(ask)).find(c => c.label === TEXT.denyAllYes)?.customId;
  assert.ok(typeof yes === "string", "the confirmation offers Deny all");
  assert.match(yes, /^verification:pend:yes:\d+$/);
  return yes;
}

/** The module's settings in guild A, as /settings stores them; and General's (staff roles). */
export function configure(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'verification'", IDS.guildA);
  const merged = { ...(row ? JSON.parse(row.value) as Record<string, unknown> : {}), ...values };
  rig.exec("insert into core_settings (guild, module, value) values (?, 'verification', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(merged));
}
export function general(rig: TemplateRig, values: Record<string, unknown>) {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'core'", IDS.guildA);
  const merged = { ...(row ? JSON.parse(row.value) as Record<string, unknown> : {}), ...values };
  rig.exec("insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", IDS.guildA, JSON.stringify(merged));
}
export const verifiedRole = (rig: TemplateRig) => {
  const [row] = rig.query<{ value: string }>("select value from core_settings where guild = ? and module = 'verification'", IDS.guildA);
  return row ? (JSON.parse(row.value) as { verifiedRole?: string }).verifiedRole : undefined;
};
type ServerRow = { alert_channel: string; alert_message: string; started_at: number; panel_message: string; panel_channel: string; verify_channel: string; made_channel: number; step2_at: number | null; hidden: number; give_total: number; plan: string | null };
export const server = (rig: TemplateRig) => rig.query<ServerRow>("select * from verification_servers where guild_id = ?", IDS.guildA)[0];
/** `/verify setup` in #verify, then the step 1 button (Set up here, or with CHANNELS Make #verify / Use this channel). */
export async function setUp(rig: TemplateRig, options: { step?: string; channel?: string; user?: User } = {}) {
  const channel = options.channel ?? VERIFY;
  const user = options.user ?? ada;
  const asked = await rig.command("verify setup", {}, { channel, ...(user.id === IDS.ada ? {} : { user }) });
  ok(asked);
  const cardId = replyId(asked);
  const step = options.step ?? "here";
  const done = await rig.click(`verification:setup:${step}:${user.id}`, { messageId: cardId, channel, ...(user.id === IDS.ada ? {} : { user }) });
  ok(done);
  return { asked, done, cardId, role: verifiedRole(rig), panel: server(rig)! };
}

/** A press of the panel's Verify button, as someone pressing it a while after their last press (core's cooldown cleared). */
export function press(rig: TemplateRig, user: User, options: { channel?: string } = {}): Promise<Run> {
  rig.exec("delete from core_cooldowns where module = 'verification'");
  return rig.click("verification:go", { user, channel: options.channel ?? VERIFY });
}

type Attempt = { id: string; expected: number; kind: string; made_at: number };
const attemptOf = (rig: TemplateRig, user: User) => rig.query<Attempt>("select id, expected, kind, made_at from verification_attempts where guild_id = ? and user_id = ?", IDS.guildA, user.id)[0];
/** A tap on the emoji card: the answer is in the attempt row, so `wrong` picks another. Two seconds pass, unless `fast`. */
export async function tap(rig: TemplateRig, user: User, run: Run, options: { wrong?: boolean; fast?: boolean } = {}): Promise<Run> {
  const attempt = attemptOf(rig, user);
  assert.ok(attempt, `no attempt to tap: ${answer(run)}`);
  if (!options.fast) rig.exec("update verification_attempts set made_at = made_at - 3000 where guild_id = ? and user_id = ?", IDS.guildA, user.id);
  const place = options.wrong ? (attempt.expected + 1) % 5 : attempt.expected;
  return rig.click(`verification:pick:${attempt.id}:${place}`, { user, messageId: shown(rig, run), channel: VERIFY });
}
/** The Answer form on the question card, submitted with `text`. */
export async function answerQuestion(rig: TemplateRig, user: User, run: Run, text: string): Promise<Run> {
  const attempt = attemptOf(rig, user);
  assert.ok(attempt && attempt.kind === "question", `no question to answer: ${answer(run)}`);
  return rig.click(`verification:answer:${attempt.id}`, { user, messageId: shown(rig, run), modal: "verification-answer", fields: { answer: text }, channel: VERIFY });
}

/** ctx.decide's answers by question id (else 0.01, "no"), and every item it was asked. */
export function decisions(rig: TemplateRig, scores: Record<string, number> = {}) {
  const asked: DecisionItem[] = [];
  const answer = (item: DecisionItem) => ({ answers: Object.fromEntries(Object.keys(item.questions).map(id => [id, { type: "noul" as const, noul: scores[id] ?? 0.01 }])) });
  rig.decide = async request => {
    asked.push(...("items" in request ? request.items : [request]));
    return "items" in request ? { results: request.items.map(answer) } : answer(request);
  };
  return { asked, scores };
}
/** Run the queue's jobs (core's drain timer) until nothing waits. */
export async function drain(rig: TemplateRig): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < 10; i++) {
    const [row] = rig.query<{ n: number }>("select count(*) as n from core_queue");
    if (!row || row.n === 0) break;
    // A test drains when it wants the work done, so nothing waits: the queue's timer comes due now.
    rig.exec("update core_queue set not_before = 0");
    rig.exec("update core_timers set due = ? where module = 'core' and kind = 'queue'", Date.now());
    rig.alarms.set("core:timer", Date.now() + 100);
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
  }
  return runs;
}
/** Fire one timer now (core's alarm comes early, as a preview's does), whatever it was set for. */
export async function fire(rig: TemplateRig, module: string, kind: string, key: string): Promise<Run> {
  const due = Date.now() + 1_000;
  rig.exec("update core_timers set due = ? where module = ? and kind = ? and key = ?", due, module, kind, key);
  rig.alarms.set("core:timer", due);
  const run = await rig.alarm();
  assert.ok(run, "core's alarm wasn't set");
  ok(run);
  return run;
}
export const options = { skip, timeout: 300_000 };
export const A = IDS.guildA, B = IDS.guildB;
const rigs = new Set<TemplateRig>();
export function checkRunsAndClose() {
  test.after(() => {
    try {
      for (const rig of rigs) for (const run of rig.runs) {
        assert.deepEqual(calls(run, "dm"), [], "verification pings in the verify channel");
        assert.doesNotMatch(JSON.stringify([run.actions, run.outcome.result, run.outcome.error]), /Not done: bots on Camel's app/i);
      }
    } finally {
      for (const rig of rigs) rig.close();
      RecordingDiscordHost.prototype.getChannel = getChannel;
      pool.close();
    }
  });
}
type Build = { kicks?: boolean; channels?: boolean; game?: boolean; modules?: string[]; storage?: "bot" | "server";
  fresh?: boolean; edit?: (files: Record<string, string>, modules: string[]) => void };
export async function start(build: Build = {}) {
  const { files, modules } = await assembleTemplate(["verification", ...(build.modules ?? [])]);
  const path = "lib/verification/config.ts";
  for (const [on, old, next] of [
    [build.kicks, "KICKS: boolean = false", "KICKS: boolean = true"],
    [build.channels, "CHANNELS: boolean = false", "CHANNELS: boolean = true"],
    [build.game, 'GAME = null as "minecraft" | null', 'GAME = "minecraft" as "minecraft" | null'],
  ] as const) if (on) {
    assert.ok(files[path]!.includes(old), old);
    files[path] = files[path]!.replace(old, next);
  }
  if (build.channels) RecordingDiscordHost.prototype.getChannel = verifyChannel;
  build.edit?.(files, modules);
  files["bot.ts"] = botTs(modules, true, build.storage ?? "server");
  const rig = await TemplateRig.start(files, pool);
  rigs.add(rig);
  if (!build.fresh) ok(await rig.command("help"));
  return rig;
}
export type Args = Record<string, unknown>;
export type Answer = Record<string, any>;
export async function read(rig: TemplateRig, name: string, args: Args = {}, who: PagePerson = "owner"): Promise<Answer> {
  const run = await rig.pageAs(who, "data", `verification_${name}`, args);
  ok(run);
  return run.outcome.result as Answer;
}
export const method = (rig: TemplateRig, name: string, args: Args, who: PagePerson = "owner") =>
  rig.pageAs(who, "method", `verification_${name}`, args);
// Discord sends the Deny checkbox in checked, separate from the modal's text fields.
export function denyCard(rig: TemplateRig, member: string, reason: string, remove: boolean, user: Person = ada, messageId?: string) {
  const event: BotEvent = { kind: "interaction", bot: BOT, guild: A, channel: STAFF, user, at: Date.now(),
    interaction: { id: "900000000000009999", token: "rig" }, customId: `verification:no:${member}`,
    modal: "verification-deny", fields: { reason }, checked: { remove }, ...(messageId ? { message: { id: messageId } } : {}) };
  return (rig as unknown as { run(event: BotEvent): Promise<Run> }).run(event);
}
export function putMember(rig: TemplateRig, person: Person, fields: Record<string, SqlValue>, guild: string = A) {
  const values = { guild_id: guild, user_id: person.id, name: person.name, ...fields };
  const columns = Object.keys(values);
  rig.execIn(guild, `insert into verification_members (${columns.join(",")}) values (${columns.map(() => "?").join(",")})`, ...Object.values(values));
}
export const member = (rig: TemplateRig, id: string) => rig.query<Answer>("select * from verification_members where guild_id = ? and user_id = ?", A, id)[0];
export const replayChannels = { [VERIFY]: "verify", [STAFF]: "verification-staff", [LOGS]: "verification-log" };
const c1 = Array.from({ length: 32 }, (_, i) => String.fromCharCode(0x80 + i)).join("");
const controls = `\r${c1}\u061c\u202e`;
export const longAnswer = '“I came for the weekend builds 🐪.”\n' + 'My sister showed me the lighthouse. '.repeat(10).trimEnd();
const first = ["Mira", "Rowan", "Inez", "Sol", "Nico", "Harper", "Jules", "Remy", "Asha", "Rafa", "Mei", "Theo", "Kit"];
const last = ["Vale", "Park", "Brooks", "Lin", "Cruz", "Stone", "Khan", "Reed"];
export const steps = ["emoji", "question", "agree", "break", "none"] as const;
const vias = ["emoji", "button", "question", "roblox", "minecraft", "staff", "application", "before-setup", "returning", "manual"];
type SeedRow = Record<string, SqlValue>;
/** Seed each table in one statement. Every row in a batch supplies the same columns. */
function insertSeedRows(rig: TemplateRig, table: string, rows: SeedRow[]) {
  const columns = Object.keys(rows[0]!);
  rig.exec(`insert into ${table} (guild_id,${columns.join(",")})
    select ?, ${columns.map(key => `json_extract(value, '$.${key}')`).join(",")} from json_each(?)`, A, JSON.stringify(rows));
}
/** The server's staff role (General's staff roles in the busy seed), held by Kato and Wren. */
export const STAFF_ROLE = IDS.roleA;
/**
 * `verified`: how many people got in besides Rowan (39 for the tests; the recordings take fewer, to stay under 512 KB).
 * Most staff decisions are Kato's and Wren's, who hold the staff role; Ada (the owner, who views the page) turned Inez
 * away and let Rowan in from the cards. Noor is part-way at the emoji after two misses, after three misses yesterday.
 * The newest event is a verified member getting in, so Activity's first row opens a verified person.
 */
export async function seedBusy(rig: TemplateRig, options: { verified?: number } = {}) {
  ok(await rig.command("help"));
  const { role } = await setUp(rig);
  assert.ok(role);
  configure(rig, { staffChannel: STAFF, logChannel: LOGS, beforeSetup: false, staffYounger: 7 * DAY });
  general(rig, { staffRoles: [STAFF_ROLE] });
  decisions(rig, { genuine: 0.5 });
  const now = Date.now(), midnight = Math.floor(now / DAY) * DAY;
  const kato = account(900, "Kato Reyes", 106, now), wren = account(700, "Wren Ali", 107, now);
  for (const person of [kato, wren]) rig.roles.set(person.id, new Set([STAFF_ROLE]));
  const staffBy = (i: number) => (i % 3 === 2 ? wren.id : kato.id);
  const people = Array.from({ length: 65 + (options.verified ?? 39) }, (_, i) => {
    const days = i < 3 ? 2 + i / 10 : i < 32 ? [0.012, 2.25, 13.5, 370.5, 333.5][i % 5]! : 100.5 + i * 7;
    // Varied surnames (a page of one surname reads like a raid). The name check's people have names that do look like staff.
    const base = `${first[i % 13]} ${last[(5 * i + 2 * Math.floor(i / 13)) % 8]}`;
    const staffLike = i >= 3 && i < 32 && i !== 4 && i % 5 >= 2 && i % 2 === 1;
    const name = i === 5 ? "June%_Park" : i === 6 ? `Ari${controls} Park` : i === 49 ? "" : staffLike ? `${["Mod", "Admin", "Staff", "Support"][i % 4]} ${first[i % 13]}` : base;
    return account(days, name, i + 1, now);
  });
  // Three people finish the check. Staff leave Mira waiting, let Rowan in and turn Inez away (Ada, from the cards).
  for (const [i, user] of people.slice(0, 3).entries()) {
    JOINED.set(user.id, now - 12 * MINUTE);
    const card = await tap(rig, user, await press(rig, user));
    ok(await answerQuestion(rig, user, card, ["My friend is building here.", "I like the redstone workshops.", "I saw the castle tour."][i]!));
    const review = member(rig, user.id)!.review_message;
    if (i === 1) ok(await rig.click(`verification:ok:${user.id}`, { channel: STAFF, messageId: review }));
    if (i === 2) ok(await denyCard(rig, user.id, "Please read the rules first.", false, ada, review));
  }
  // Their press, wait and decision spread over the minutes the seed says they've been here (the flow ran just now).
  for (const [user, pressed, decided] of [[people[0]!, 11, 10], [people[1]!, 9, 6], [people[2]!, 8, 4]] as const) {
    rig.exec(`update verification_events set at = case kind when 'start' then ? when 'staff' then ? when 'pass' then ? else at end where guild_id = ? and user_id = ?`,
      now - pressed * MINUTE, now - (pressed - 1) * MINUTE, now - decided * MINUTE, A, user.id);
    rig.exec("update verification_members set at = ?, joined_at = ? where guild_id = ? and user_id = ?", now - decided * MINUTE, now - 12 * MINUTE, A, user.id);
  }
  const waiting = [people[0]!, ...people.slice(3, 32)], unfinished = people.slice(32, 52);
  const denied = [people[2]!, ...people.slice(52, 61)], removed = people.slice(61, 65), verified = [people[1]!, ...people.slice(65)];
  const made = (user: Person) => Number(BigInt(user.id) >> 22n) + 1_420_070_400_000;
  const members: SeedRow[] = [], attempts: SeedRow[] = [], history: SeedRow[] = [];
  function event(kind: string, user: User, at: number) {
    const accountAt = kind === "join" || kind === "start" ? made(user) : 0;
    history.push({ kind, user_id: user.id, at, account_at: accountAt, young: accountAt && at - accountAt < RAID_NEW_ACCOUNT_MS ? 1 : 0 });
  }
  const verifiedRows = new Map<string, SeedRow>();
  for (const [index, user] of people.slice(3).entries()) {
    const i = index + 3, at = Math.max(made(user) + 2 * MINUTE, now - (34.5 - Math.min(i, 32)) * MINUTE);
    const joined = Math.max(made(user) + MINUTE, at - (i < 32 || i === 52 ? 5 * MINUTE : 30 * DAY));
    JOINED.set(user.id, joined);
    const common = { user_id: user.id, name: user.name, at, account_at: made(user), joined_at: joined, left_at: null,
      by: "", via: "", reason: "", answer: null, signals: "[]", denials: 0, deny_reason: null, break_until: 0 };
    if (i < 32) {
      const reason = i === 4 ? `their answer mentioned “<@${people[0]!.id}>”` : at - made(user) < 7 * DAY ? TEXT.reasons.young("7 days")
        : i % 2 ? TEXT.reasons.name : TEXT.reasons.unsure;
      members.push({ ...common, status: "pending", left_at: i === 3 ? now - 2 * MINUTE : null, denials: i === 4 ? 2 : i === 5 ? 1 : 0,
        reason, answer: i === 4 ? longAnswer.replace("\n", `${controls}\n`) : reason === TEXT.reasons.name ? null : "My friend plays here.",
        signals: i === 4 ? '["answered quickly","no profile picture"]' : "[]" });
      event("start", user, at - 30_000);
      event("staff", user, at);
      if (i === 3) JOINED.set(user.id, null);
    } else if (i < 52) {
      const j = i - 32, step = j < 10 ? steps[j % 5]! : "none";
      const stopped = step === "break" ? now - (7 + j / 10) * MINUTE
        : now - [0.25, 0.75, 3.25, 14.25][Math.floor(j / 5)]! * DAY - j * MINUTE;
      JOINED.set(user.id, stopped - HOUR);
      event("start", user, stopped);
      let breakUntil = 0;
      if (step === "break") {
        for (const minutes of [1, 3, 5]) event("miss", user, stopped + minutes * MINUTE);
        breakUntil = stopped + 5 * MINUTE + MISS_BREAK_MS;
      } else if (step !== "none") {
        attempts.push({ user_id: user.id, id: `step${i}`, kind: step, expected: -1, data: "{}", made_at: stopped });
      }
      members.push({ ...common, joined_at: stopped - HOUR, status: "started", at: stopped, break_until: breakUntil });
    } else if (i < 65) {
      // Decisions spread over the last two days, by Kato and Wren.
      const decided = now - (i < 61 ? (i - 51) * 3 * HOUR : (i - 60) * 5 * HOUR);
      members.push({ ...common, at: decided, status: i < 61 ? "denied" : "removed", by: staffBy(i), denials: i === 52 ? 3 : i < 61 ? 1 : 0,
        deny_reason: i < 61 && i !== 53 ? "Please tell us which workshop you want to join." : null });
      if (i === 52) {
        // Three staff reviews. The oldest just passed 30 days and awaits the daily cleanup.
        for (const elapsed of [30 * DAY + HOUR, 8 * DAY, 0]) {
          const start = decided - elapsed - 5 * MINUTE;
          for (const [n, kind] of ["join", "start", "miss", "start", "staff"].entries()) event(kind, user, start + n * MINUTE);
        }
      }
    } else {
      const via = vias[i % vias.length]!;
      const row = { ...common, status: "verified", via, by: ["staff", "manual", "application"].includes(via) ? staffBy(i) : "" };
      members.push(row);
      verifiedRows.set(user.id, row);
      rig.roles.set(user.id, new Set([role]));
    }
  }
  const visitor = account(400, "Robin Ash", 105, now);
  // Two weeks of a busy server, a different day each day: joins, presses, passes, staff waits and misses.
  for (let day = 0; day < 14; day++) {
    const at = midnight - (13 - day) * DAY + Math.min(12 * HOUR, Math.max(0, now - midnight - 10 * MINUTE));
    const passes = Array.from({ length: 3 + (day * 5) % 7 }, (_, n) => verified[1 + (day * 3 + n) % (verified.length - 1)]!);
    const waits = Array.from({ length: 1 + day % 3 }, (_, n) => verified[1 + (day * 5 + n + 20) % (verified.length - 1)]!);
    const misses = passes.slice(0, (day * 2) % 5);
    const joins = [...passes, ...waits, ...(day === 13 ? [visitor] : [])];
    const kinds: Array<[string, User[]]> = [["join", joins], ["start", [...passes, ...waits]], ["miss", misses], ["staff", waits], ["pass", passes]];
    for (const [k, [kind, users]] of kinds.entries()) {
      for (const [n, user] of users.entries()) event(kind, user, at + k * 100 + n);
    }
  }
  // Noor: three misses at the emoji yesterday (a break), and today two more, part-way at the emoji again.
  const noor = account(41.5, "Noor Haddad", 108, now);
  JOINED.set(noor.id, now - 21 * HOUR);
  event("join", noor, now - 21 * HOUR);
  event("start", noor, now - 20 * HOUR);
  for (const minutes of [1, 2, 4]) event("miss", noor, now - 20 * HOUR + minutes * MINUTE);
  event("start", noor, now - 3 * MINUTE);
  for (const minutes of [2, 1]) event("miss", noor, now - minutes * MINUTE);
  members.push({ user_id: noor.id, name: noor.name, at: now - 3 * MINUTE, account_at: made(noor), joined_at: now - 21 * HOUR, left_at: null,
    by: "", via: "", reason: "", answer: null, signals: "[]", denials: 0, deny_reason: null, break_until: 0, status: "started" });
  attempts.push({ user_id: noor.id, id: "stepnoor", kind: "emoji", expected: 2,
    data: JSON.stringify({ steps: [], agree: false, question: "missed", staff: [], wait: null, signals: [], challenge: "emoji", gate: null, named: true, answerMisses: 0 }),
    made_at: now - MINUTE });
  // The newest event: a verified member just got in by tapping the emoji.
  const newest = verified[1]!;
  for (const [kind, ago] of [["join", 4 * MINUTE], ["start", 50_000], ["pass", 20_000]] as const) event(kind, newest, now - ago);
  // A verified member's record says when they got in: their last pass (else long before the fortnight).
  for (const [id, row] of verifiedRows) {
    const passes = history.filter(e => e.kind === "pass" && e.user_id === id).map(e => e.at as number);
    row.at = passes.length ? Math.max(...passes) : now - 20 * DAY;
    row.via = id === newest.id ? "emoji" : row.via;
    row.by = id === newest.id ? "" : row.by;
  }
  insertSeedRows(rig, "verification_members", members);
  insertSeedRows(rig, "verification_attempts", attempts);
  insertSeedRows(rig, "verification_events", history);
  return { now, role, people, visitor, waiting, unfinished, denied, removed, verified, kato, wren, noor, newest,
    users: Object.fromEntries([ada, kato, wren, noor, ...people, visitor].map(p => [p.id, p.name.replace(controls, "") || "Unknown member"])) };
}
