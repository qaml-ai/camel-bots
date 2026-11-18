// Verification dashboard tests and the replay seed run the same code as the Discord cards.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { BotEvent, DecisionItem, GuildMember, SqlValue } from "../src/types.ts";
import { BOT, IDS, lastMessage, TemplateRig, textOf, type PagePerson, type Person, type Run } from "./template-harness.ts";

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
export async function seedBusy(rig: TemplateRig) {
  await rig.command("help");
  const { role } = await setUp(rig);
  configure(rig, { staffChannel: STAFF, logChannel: LOGS, beforeSetup: false });
  decisions(rig, { genuine: 0.5 });
  const now = Date.now(), midnight = Math.floor(now / DAY) * DAY;
  const people = Array.from({ length: 104 }, (_, i) => {
    const name = i === 5 ? "June%_Park" : i === 6 ? `Ari${controls} Park` : i === 49 ? "" : `${first[i % 13]} ${last[Math.floor(i / 13)]}`;
    const days = i < 3 ? 2 + i / 10 : i < 32 ? [0.012, 2.25, 13.5, 370.5, 750.5][i % 5]! : 100.5 + i * 7;
    return account(days, name, i + 1, now);
  });
  // Three people finish the check. Staff leave Mira waiting, let Rowan in and turn Inez away.
  for (const [i, user] of people.slice(0, 3).entries()) {
    JOINED.set(user.id, now - 8 * MINUTE);
    const card = await tap(rig, user, await press(rig, user));
    await answerQuestion(rig, user, card, ["My friend is building here.", "I like the redstone workshops.", "I saw the castle tour."][i]!);
    const review = member(rig, user.id)!.review_message;
    if (i === 1) await rig.click(`verification:ok:${user.id}`, { channel: STAFF, messageId: review });
    if (i === 2) await denyCard(rig, user.id, "Please read the rules first.", false, ada, review);
  }
  const waiting = [people[0]!, ...people.slice(3, 32)], unfinished = people.slice(32, 52);
  const denied = [people[2]!, ...people.slice(52, 61)], removed = people.slice(61, 65), verified = [people[1]!, ...people.slice(65)];
  const made = (user: Person) => Number(BigInt(user.id) >> 22n) + 1_420_070_400_000;
  for (const [index, user] of people.slice(3).entries()) {
    const i = index + 3, at = Math.max(made(user) + 2 * MINUTE, now - (34.5 - Math.min(i, 32)) * MINUTE);
    const joined = Math.max(made(user) + MINUTE, at - (i < 32 ? 5 * MINUTE : 30 * DAY));
    JOINED.set(user.id, joined);
    const common = { at, account_at: made(user), joined_at: joined };
    if (i < 32) {
      putMember(rig, user, { ...common, status: "pending", left_at: i === 3 ? now - 2 * MINUTE : null, denials: i === 4 ? 2 : 0,
        reason: i === 4 ? `their answer mentioned “<@${people[0]!.id}>”` : "their account is new",
        answer: i === 4 ? longAnswer.replace("\n", `${controls}\n`) : null, signals: i === 4 ? '["answered quickly","no profile picture"]' : "[]" });
      if (i === 3) JOINED.set(user.id, null);
    } else if (i < 52) {
      const j = i - 32, step = steps[j % 5]!, stopped = now - [0.25, 3.25, 14.25, 42.25][Math.floor(j / 5)]! * DAY - j * MINUTE;
      JOINED.set(user.id, stopped - HOUR);
      putMember(rig, user, { ...common, joined_at: stopped - HOUR, status: "started", at: stopped, break_until: step === "break" ? now + 25.5 * MINUTE : 0 });
      if (step !== "none" && step !== "break") rig.exec("insert into verification_attempts (guild_id,user_id,id,kind,made_at) values (?,?,?,?,?)", A, user.id, `step${i}`, step, stopped);
    } else if (i < 65) {
      putMember(rig, user, { ...common, status: i < 61 ? "denied" : "removed", by: ada.id, denials: i === 52 ? 3 : i < 61 ? 1 : 0,
        deny_reason: i < 61 ? "Please tell us which workshop you want to join." : null });
    } else {
      const via = vias[i % vias.length]!;
      putMember(rig, user, { ...common, status: "verified", via, by: ["staff", "manual", "application"].includes(via) ? ada.id : "" });
      rig.roles.set(user.id, new Set([role!]));
    }
  }
  const visitor = account(400, "Robin Ash", 105, now);
  // Two weeks of a busy server, a different day each day: joins, presses, passes, staff waits and misses.
  for (let day = 0; day < 14; day++) {
    const at = midnight - (13 - day) * DAY + Math.min(12 * HOUR, Math.max(0, now - midnight - MINUTE));
    const passes = Array.from({ length: 3 + (day * 5) % 7 }, (_, n) => verified[1 + (day * 3 + n) % (verified.length - 1)]!);
    const waits = Array.from({ length: 1 + day % 3 }, (_, n) => verified[1 + (day * 5 + n + 20) % (verified.length - 1)]!);
    const misses = Array.from({ length: (day * 2) % 5 }, (_, n) => unfinished[(day + n * 7) % unfinished.length]!);
    const joins = [...passes, ...waits, ...(day === 13 ? [visitor] : [])];
    const kinds: Array<[string, User[]]> = [["join", joins], ["start", [...passes, ...waits, ...misses]], ["pass", passes], ["staff", waits], ["miss", misses]];
    for (const [k, [kind, users]] of kinds.entries()) {
      for (const [n, user] of users.entries()) rig.exec("insert into verification_events (guild_id,kind,at,user_id,account_at) values (?,?,?,?,?)", A, kind, at + k * 100 + n, user.id, made(user));
    }
  }
  return { now, people, visitor, waiting, unfinished, denied, removed, verified,
    users: Object.fromEntries([ada, ...people, visitor].map(p => [p.id, p.name.replace(controls, "") || "Unknown member"])) };
}
