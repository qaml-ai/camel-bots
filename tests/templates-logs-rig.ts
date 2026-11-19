// The logs tests share their events, page callers and a server seed for dashboard pictures.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import type { BotEvent } from "../src/types.ts";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import type { ChannelInfo } from "../src/types.ts";
import { BOT, IDS, TemplateRig, type PageAs, type PagePerson, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
test.after(() => pool.close());

export type Person = { id: string; name: string };
export const ADA: Person = { id: IDS.ada, name: "Ada" };
export const BO: Person = { id: IDS.bo, name: "Bo" };
export const CY: Person = { id: IDS.cy, name: "Cy" };
export const LOG = IDS.levels;
export const A = "200000000000000031", B = "200000000000000032";
export const C = "200000000000000033", D = "200000000000000034", E = "200000000000000035";
export const F = "200000000000000036";
export const HOUR = 3_600_000;
export const DAY = 86_400_000;

/**
 * The test servers' channels, as a server lists them (the rig has none of its own): core.checkSettingIn checks a saved
 * channel against them. Server A has the log, the general and spam channels and A to E; server B has B, its general
 * and F, so A is another server's channel there.
 */
const TEXT_CHANNELS: Record<string, string[]> = {
  [IDS.guildA]: [LOG, IDS.general, IDS.spam, A, B, C, D, E],
  [IDS.guildB]: [B, IDS.otherGeneral, F],
};
RecordingDiscordHost.prototype.listChannels = async function (this: RecordingDiscordHost, guild: string | null) {
  return (TEXT_CHANNELS[guild ?? IDS.guildA] ?? []).map((id, position) => ({ id, guild: guild ?? IDS.guildA, name: `channel-${position}`, type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position, overwrites: [] }) as ChannelInfo);
};

let serial = 0;
/** A Discord id made `ago` ms ago (a message's, or an account's: its age is in its id). */
export const snowflake = (ago = 0) => (((BigInt(Date.now() - ago) - 1_420_070_400_000n) << 22n) + BigInt(++serial % 4_000_000)).toString();
export const send = (rig: TemplateRig, event: Record<string, unknown>) => (rig as unknown as { run(event: BotEvent): Promise<Run> }).run({ bot: BOT, at: Date.now(), ...event } as unknown as BotEvent);
export const message = (rig: TemplateRig, content: string, options: { user?: Person; channel?: string; id?: string; at?: number } = {}) => send(rig, {
  kind: "message", guild: IDS.guildA, channel: options.channel ?? IDS.general, user: options.user ?? BO, at: options.at ?? Date.now(),
  message: { id: options.id ?? snowflake(), content, mentionsBot: false },
});
export const deleted = (rig: TemplateRig, messages: string[], channel: string = IDS.general) => send(rig, { kind: "messageDeleted", guild: IDS.guildA, channel, user: null, messages });
export const edited = (rig: TemplateRig, id: string, content: string, channel: string = IDS.general) => send(rig, { kind: "messageEdited", guild: IDS.guildA, channel, user: BO, message: { id, content, editedAt: Date.now() } });
export const audit = (rig: TemplateRig, entry: Record<string, unknown>) => send(rig, { kind: "audit", guild: IDS.guildA, channel: null, user: { id: IDS.ada, name: "" }, entry: { id: snowflake(), type: 0, user: IDS.ada, reason: null, at: Date.now(), ...entry } });

export type Sent = { embeds?: Array<{ title?: string; color?: number; description?: string; footer?: { text: string }; fields?: Array<{ name: string; value: string; inline?: boolean }> }>; files?: Array<{ name: string }> };
export const calls = (run: Run, method: string) => run.calls.filter(call => call.method === method);
/** What the log posted: its flush timer made due and fired. */
export async function flushed(rig: TemplateRig): Promise<Sent[]> {
  rig.exec("update core_timers set due = ? where kind = 'flush'", Date.now() - 1);
  rig.alarms.set("core:timer", Date.now() - 1);
  const run = await rig.alarm();
  return run ? calls(run, "send").filter(call => call.args[0] === LOG).map(call => call.args[1] as Sent) : [];
}
export const embeds = (sent: Sent[]) => sent.flatMap(one => one.embeds ?? []);
export const field = (embed: { fields?: Array<{ name: string; value: string }> } | undefined, name: string) => embed?.fields?.find(found => found.name === name)?.value ?? "";
export const setModule = (rig: TemplateRig, module: string, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, ?, ?) on conflict (guild, module) do update set value = excluded.value", guild, module, JSON.stringify(values));

export async function rigWith(ids: string[] | Record<string, string> = ["logs"]): Promise<TemplateRig> {
  const rig = await TemplateRig.start(ids, pool);
  await rig.command("help");
  setModule(rig, "logs", { logChannel: LOG });
  if (rig.version.manifest.ui?.data.moderation_overview) {
    setModule(rig, "moderation", { alertChannel: IDS.spam });
    rig.exec("insert into moderation_server (guild_id, key, value) values (?, 'ended_gentle', '1')", IDS.guildA);
  }
  return rig;
}

export const ok = (run: Run) => assert.equal(run.outcome.ok, true, `${run.outcome.reason ?? ""}: ${run.outcome.error ?? ""}\n${run.logs.join("\n")}`);
export type Overview = {
  waiting: number; logChannel?: string; unset_line?: string; waiting_line?: string;
  problems?: Array<{ text: string; steps: string; channel?: string }>; problems_hint?: string;
  logDeletes: boolean; logEdits: boolean; logRoles: boolean; logServer: boolean;
  logJoins: "new" | "all" | "off"; joins_on: boolean; logSkip: string[]; keepText: number; keep_shown: boolean; keep_line?: string;
  messages_to: "log" | "own"; joins_to: "log" | "own"; roles_to: "log" | "own"; server_to: "log" | "own";
  messagesChannel?: string; joinsChannel?: string; rolesChannel?: string; serverChannel?: string;
  samples: Record<"messages" | "joins" | "roles" | "server", Sent>;
};

/** The short words actually returned by handlers. Samples are Discord messages and are exempt from this sweep. */
export const pageWords = new Set<string>();
function remember(run: Run): void {
  if (run.outcome.reason === "refused" && run.outcome.error) pageWords.add(run.outcome.error);
  const answer = run.outcome.result;
  if (answer && typeof answer === "object" && !Array.isArray(answer)) {
    for (const [key, value] of Object.entries(answer)) if ((key === "done" || key.endsWith("_line") || key === "problems_hint") && typeof value === "string") pageWords.add(value);
    for (const problem of (answer as Partial<Overview>).problems ?? []) {
      pageWords.add(problem.text);
      pageWords.add(problem.steps);
    }
  }
}

/** The overview as camel calls it. A successful read asks Discord nothing. */
export async function read(rig: TemplateRig, args: Record<string, unknown> = {}, who: PagePerson = "owner", as: PageAs = {}): Promise<Overview> {
  const run = await rig.pageAs(who, "data", "logs_overview", args, as);
  ok(run);
  const overview = run.outcome.result as Overview;
  assert.deepEqual(run.calls, [], "the overview is SQL only");
  remember(run);
  return overview;
}

/** A method's run, including refusals, for its effects and exact words. */
export async function act(rig: TemplateRig, method: "settings" | "post", args: Record<string, unknown>, who: PagePerson = "owner", as: PageAs = {}): Promise<Run> {
  const run = await rig.pageAs(who, "method", `logs_${method}`, args, as);
  remember(run);
  return run;
}

/** Send a test entry's minute (one per server) over, so a test can press it again at once. */
export const endTestCooldown = (rig: TemplateRig, guild: string = IDS.guildA) =>
  rig.execIn(guild, "update core_cooldowns set until = 0 where guild = ? and module = 'logs' and name = 'test'", guild);

/** The flush timer made due and fired once, including sends to groups' own channels. */
export async function flushRun(rig: TemplateRig): Promise<Run> {
  rig.exec("update core_timers set due = ? where kind = 'flush'", Date.now() - 1);
  rig.alarms.set("core:timer", Date.now() - 1);
  const run = await rig.alarm();
  assert.ok(run, "the flush alarm ran");
  ok(run);
  return run;
}
/** Schedule another flush after a refusal consumed the previous timer. */
export function armFlush(rig: TemplateRig): void {
  rig.exec("insert into core_timers (module, guild, kind, key, due) values ('logs', ?, 'flush', ?, ?) on conflict (module, guild, kind, key) do update set due = excluded.due", IDS.guildA, IDS.guildA, Date.now() - 1);
  rig.alarms.set("core:timer", Date.now() - 1);
}
export const sentTo = (run: Run, channel: string) => calls(run, "send").filter(call => call.args[0] === channel).map(call => call.args[1] as Sent);
export const bufferRows = (rig: TemplateRig) => rig.query<{ n: number }>("select count(*) as n from logs_buffer where guild_id = ?", IDS.guildA)[0]!.n;
export const settingsRow = (rig: TemplateRig, guild: string = IDS.guildA) => JSON.parse(rig.queryIn<{ value: string }>(guild,
  "select value from core_settings where guild = ? and module = 'logs'", guild)[0]!.value) as Record<string, unknown>;

/** Rows and alarms a refused press must leave unchanged. */
export const stateOf = (rig: TemplateRig, guild: string = IDS.guildA) => ({
  settings: rig.queryIn(guild, "select * from core_settings where guild = ? order by module", guild),
  problems: rig.queryIn(guild, "select * from core_problems where guild = ? order by module, purpose", guild),
  buffer: rig.queryIn(guild, "select * from logs_buffer where guild_id = ? order by id", guild),
  timers: rig.queryIn(guild, "select * from core_timers where guild = ? order by module, kind, key", guild),
  alarms: [...rig.alarms],
});

/**
 * A game community after a busy evening. All entries come from events. Only their waiting times are moved by SQL.
 * Pass moderation with a rig containing moderation; the same seed then uses its message cache.
 */
export async function seedLogsServer(rig: TemplateRig, options: { noLog?: boolean; waiting?: boolean; moderation?: boolean } = {}): Promise<void> {
  const moderation = options.moderation ?? !!rig.version.manifest.ui?.data.moderation_overview;
  assert.equal(!!rig.version.manifest.ui?.data.moderation_overview, moderation, "the seed's modules match the rig");
  ok(await rig.command("help"));
  const settings = { logChannel: LOG, messagesChannel: A, logSkip: [B, C], ...(!moderation ? { keepText: 2 * HOUR } : {}) };
  setModule(rig, "logs", settings);
  const now = Date.now();
  const id = (n: number, ago = 400 * DAY) => (((BigInt(now - ago) - 1_420_070_400_000n) << 22n) + BigInt(n)).toString();
  const people = ["Mina", "Theo", "Lena", "Owen", "Rae", "Jules"].map((name, i) => ({ id: id(100 + i), name }));
  const words = ["I'll bring the extra controllers.", "The map is pinned above.", "Can we start after dinner?", "Thanks for hosting tonight.", "We still have room for two.", "See you in the voice channel."];
  for (let i = 0; i < 18; i++) {
    ok(await message(rig, `${words[i % words.length]} Round ${i + 1}.`, { id: id(i + 1), user: people[i % people.length]!, at: now - (40 - i) * 60_000 }));
    ok(await deleted(rig, [id(i + 1)]));
  }
  for (let i = 0; i < 6; i++) {
    ok(await message(rig, `Round ${i + 1} starts at eight.`, { id: id(30 + i), user: people[i]!, at: now - (20 - i) * 60_000 }));
    ok(await edited(rig, id(30 + i), `Round ${i + 1} starts at nine.`));
  }
  const bulk = [40, 41, 42, 43].map(n => id(n));
  for (const [i, messageId] of bulk.entries()) ok(await message(rig, words[i]!, { id: messageId, user: people[i]!, at: now - 10 * 60_000 }));
  ok(await deleted(rig, bulk));
  for (let i = 0; i < 3; i++) ok(await rig.member("join", { user: { id: id(200 + i, 2 * DAY), name: ["Kit", "Alex", "Nia"][i]! } }));
  ok(await audit(rig, { action: "memberRoleUpdate", target: people[0]!.id, changes: [{ key: "$add", new: [{ id: IDS.roleA, name: "Event host" }] }] }));
  ok(await audit(rig, { action: "ban", target: people[1]!.id, reason: "Repeated invite spam after a warning" }));
  for (const [i, name] of ["announcements", "game-night", "screenshots"].entries()) {
    ok(await audit(rig, { action: "channelCreate", target: id(300 + i), changes: [{ key: "name", new: name }] }));
  }
  const evening = await flushRun(rig);
  assert.equal(embeds([...sentTo(evening, LOG), ...sentTo(evening, A)]).length, 33);
  assert.equal(bufferRows(rig), 0, "the evening's 33 entries posted");
  if (options.noLog) setModule(rig, "logs", { ...settings, logChannel: null });
  if (!options.noLog && options.waiting !== false) {
    rig.refuse.set(A, "Missing Permissions (50013)");
    for (let i = 0; i < 14; i++) {
      ok(await message(rig, `${words[i % words.length]} Next game ${i + 1}.`, { id: id(400 + i), user: people[i % people.length]!, at: now - (14 - i) * 60_000 }));
      ok(await deleted(rig, [id(400 + i)]));
    }
    await flushRun(rig);
    rig.exec("update logs_buffer set at = ? + id * 1000 where guild_id = ?", Date.now() - 20 * 60_000 - 1000, IDS.guildA);
    assert.equal(bufferRows(rig), 14);
  }
}

/** Ten long edits are buffered, as in a busy channel. */
export async function longEdits(rig: TemplateRig, count = 10): Promise<void> {
  const long = (n: number) => `v${n} ${"a long message about the raid boss strategy and who brings what ".repeat(16)}`;
  for (let i = 0; i < count; i++) {
    const id = snowflake();
    await message(rig, long(i), { id, user: CY });
    await edited(rig, id, `${long(i)} edited`);
  }
}
export const chars = (sent: Sent) => (sent.embeds ?? []).reduce((sum, embed) => sum + (embed.title?.length ?? 0) + (embed.description?.length ?? 0) + (embed.fields ?? []).reduce((all, one) => all + one.name.length + one.value.length, 0), 0);
export const logSends = (run: Run) => calls(run, "send").filter(call => call.args[0] === LOG).map(call => call.args[1] as Sent);

