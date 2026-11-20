// Guild A after a few weeks of earning, shopping and answering requests. The dashboard tests and the recorded
// answers use the same people, prices and history. Purchases and requests go through the bot as they do live.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { RecordingDiscordHost } from "../src/app/preview.ts";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { jsonValueProblem } from "../src/shared/bot-ui.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { ChannelInfo, GuildMember, GuildRole } from "../src/types.ts";
import { IDS, PAGE_PEOPLE, TemplateRig, type Person, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });
export const DAY = 86_400_000;
export const A = IDS.guildA;
export const ada = PAGE_PEOPLE.owner.user, bo = PAGE_PEOPLE.manager.user, cy = PAGE_PEOPLE.member.user, dee = PAGE_PEOPLE.staff.user;
export const POWER = "400000000000000019";
export const timedOut = new Set<string>(), absent = new Set<string>(), bots = new Set<string>();
const role = (id: string, name: string, position: number, permissions: GuildRole["permissions"] = []): GuildRole =>
  ({ id, name, position, permissions, color: 0, managed: false, hoist: false, mentionable: false });
export const roles = [role(IDS.roleA, "VIP", 3), role(IDS.roleB, "Crew", 4), role(IDS.roleC, "Gold", 7), role(POWER, "Steward", 2, ["manageMessages"])];
const channel = (guild: string, id: string, name: string, type: ChannelInfo["type"]): ChannelInfo =>
  ({ guild, id, name, type, position: 0, topic: null, category: null, slowmode: 0, nsfw: false, overwrites: [] });

/** A bare TemplateRig supplies people but no channel labels. Give its picker two real text channels and a voice channel. */
export function patchHost() {
  const host = RecordingDiscordHost.prototype;
  const { listRoles, fetchMember, listChannels, send } = host;
  host.listRoles = async function (guild) {
    return [...await listRoles.call(this, guild), ...(guild === A ? roles : [])];
  };
  const members: { fetchMember(guild: string, user: string): Promise<GuildMember | null> } = host;
  members.fetchMember = async function (this: RecordingDiscordHost, guild, user) {
    if (absent.has(user)) return null;
    const member = await fetchMember.call(this, guild, user);
    const person = Object.values(PAGE_PEOPLE).find(p => p.user.id === user);
    return { ...member, name: person?.user.name ?? member.name, ...(bots.has(user) ? { bot: true } : {}), ...(timedOut.has(user) ? { timedOutUntil: Date.now() + DAY } : {}) };
  };
  host.listChannels = async function (guild) {
    const existing = await listChannels.call(this, guild);
    return existing.concat(guild === A ? [channel(A, IDS.general, "general", "text"), channel(A, IDS.levels, "log", "text"),
      channel(A, IDS.spam, "requests", "text"), channel(A, IDS.lounge, "Lounge", "voice")] : [channel(IDS.guildB, IDS.otherGeneral, "general", "text")]);
  };
  // The host normally gives messages random snowflakes. Keep each request's link stable in subsequent recordings,
  // including the host's own-message check when Done edits it.
  host.send = async function (where, message) {
    const posted = await send.call(this, where, message);
    const request = where === IDS.spam && /\(request (\d+)\)\./.exec(typeof message === "string" ? message : message.content ?? "");
    if (!request) return posted;
    const action = this.actions.find(a => a.type === "send" && a.id === posted.id);
    assert.ok(action?.type === "send");
    action.id = String(800000000000000000n + BigInt(request[1]!));
    return { id: action.id };
  };
  return () => {
    host.listRoles = listRoles;
    members.fetchMember = fetchMember;
    host.listChannels = listChannels;
    host.send = send;
    timedOut.clear();
    absent.clear();
    bots.clear();
  };
}

export async function economyRig(storage: "bot" | "server" = "bot", modules: string[] = ["economy"]) {
  const assembled = await assembleTemplate(modules);
  return TemplateRig.start({ ...assembled.files, "bot.ts": botTs(assembled.modules, true, storage) }, pool);
}

export function ok(run: Run) {
  assert.equal(run.outcome.ok, true, [run.outcome.reason, run.outcome.error, ...run.logs].filter(Boolean).join("\n"));
  return run;
}

export type Args = Record<string, unknown>;
export type Answer = Record<string, any>;
export function answer(rig: TemplateRig, kind: "data" | "methods", short: string, run: Run): Answer {
  const name = `economy_${short}`;
  const value = ok(run).outcome.result;
  assert.equal(jsonValueProblem(rig.version.manifest.ui![kind][name]!.output!, value, Infinity), null, name);
  if (kind === "methods") assert.match((value as { done: string }).done, /\S/, name);
  return value as Answer;
}

/** The page's gap between one member's presses (BUY_GAP_MS). */
export const BUY_GAP = 3_000;

/**
 * Move just the latest press back on the real clock: its log line, and the page's gap after it (core's `item`
 * cooldown, BUY_GAP_MS in economy's dashboard.ts from the press). The next press can run without sleeping.
 */
export function lastPress(rig: TemplateRig, user: string, at = Date.now() - 60_000) {
  rig.exec("update economy_log set at = ? where guild_id = ? and id = (select max(id) from economy_log where guild_id = ? and user_id = ? and kind in ('bought', 'used'))", at, A, A, user);
  rig.exec("update core_cooldowns set until = ? where guild = ? and module = 'economy' and name = 'item' and user_id = ?", at + BUY_GAP, A, user);
}

/** The settings the page's forms loaded (their defaults and their `was`), as staff see them now. */
export async function loaded(rig: TemplateRig): Promise<Answer> {
  return answer(rig, "data", "overview", await rig.page("data", "economy_overview", {})).settings as Answer;
}

export function assertLedger(rig: TemplateRig) {
  for (const row of rig.query<{ user_id: string; balance: number; days: number; log: number }>(
    `select m.user_id, m.balance,
       coalesce((select sum(daily + pay + work + chat + prizes + won - wagered) from economy_days d where d.guild_id = m.guild_id and d.user_id = m.user_id), 0) as days,
       coalesce((select sum(delta) from economy_log l where l.guild_id = m.guild_id and l.user_id = m.user_id), 0) as log
     from economy_members m where m.guild_id = ?`, A)) {
    assert.equal(row.balance, row.days + row.log, row.user_id);
    assert.ok(row.balance >= 0, row.user_id);
  }
}

export interface Seeded {
  items: Record<string, number>;
  requests: { open: number[]; done: number[] };
  jobs: Record<string, number>;
  people: { ada: Person; bo: Person; cy: Person; dee: Person; others: Person[]; frozen: Person };
  seededAt: number;
}
export const VIP = "VIP for a week", SHOUT = "Shout-out", MEDAL = "🎖️ Medal", TROPHY = "🏆 Golden trophy";
export const PRIVATE = "Tell staff which song to play.";
/** Shout-out's description: what a member is asking for, shown in the shop and on staff's Requests tab. */
export const SHOUT_ABOUT = "A song of your choice on the next stream.";
/** A member's name of 60 characters, as long as a page row has to show. */
export const LONG_NAME = "Keeper of the Golden Trophy and Every Shiny Coin in the Land";

/** All row numbers come from the bot's own counters. Bulk day rows use the same totals as ledger.ts. */
export async function seed(rig: TemplateRig): Promise<Seeded> {
  ok(await rig.command("coins richest"));
  const seededAt = Date.now(), today = Math.floor(seededAt / DAY);
  const method = async (short: string, args: Args, user: Person = ada) =>
    answer(rig, "methods", short, await rig.page("method", `economy_${short}`, args, { user }));
  await method("settings", { form: "channels", economy_logChannel: IDS.levels, economy_requestChannel: IDS.spam, chatCoins: true, was: {} });
  await method("staff", { what: "boost", times: 2, length: DAY });
  for (const [user, amount] of [[ada, 16_000], [bo, 7_000], [cy, 6_500]] as const) {
    ok(await rig.command("coins change", { action: "give", member: user.id, amount, reason: `Welcome, ${user.name}` }));
  }
  ok(await rig.command("coins give", { member: bo.id, amount: 30, note: "For the poster" }));
  ok(await rig.command("coins give", { member: ada.id, amount: 50, note: "Thanks for hosting" }, { user: cy }));
  assert.deepEqual(rig.query("select user_id, balance from economy_members where guild_id=? order by user_id", A),
    [{ user_id: ada.id, balance: 16_020 }, { user_id: bo.id, balance: 7030 }, { user_id: cy.id, balance: 6450 }]);
  // Names as a real server's: handles, display names, one of 60 characters, one with a bidi control and a bell in it.
  const NAMES = ["mika", "noor", "tov", "dax", "quill", "lumen", "sable", "wren", "kato", "rook", "ash", "bea", "juno", "pixel", "ivy",
    "Jun Park", "Priya", "theo.wav", "lena", "sam_k", "orbit", "Captain Crunch"];
  const others = Array.from({ length: 25 }, (_, i) => ({
    id: String(310000000000000001n + BigInt(i)),
    name: i === 0 ? LONG_NAME : i === 1 ? "Re\u202ena\u0007" : NAMES[i - 2] ?? `member ${i + 1}`,
  }));
  const frozen = others[8]!;
  for (const [i, user] of others.entries()) {
    const pay = 100 + 7 * i;
    rig.exec("insert into economy_members(guild_id,user_id,name,balance,earned,frozen) values(?,?,?,?,?,?)", A, user.id, user.name, pay, pay, Number(user === frozen));
    rig.exec("insert into economy_days(guild_id,user_id,day,work,works) values(?,?,?,?,1)", A, user.id, today - 16, pay);
  }
  for (const user of [ada, ...others.slice(0, 9)]) {
    rig.exec(`with recursive days(n) as (values(0) union all select n+1 from days where n<13)
      insert into economy_days(guild_id,user_id,day,daily,work,works,chat,chats,wagered,won,games)
      select ?, ?, ?-n, 100, 40, 1, 12, 4, 10, 4, 1 from days`, A, user.id, today);
    rig.exec("update economy_members set balance=balance+14*146, earned=earned+14*152 where guild_id=? and user_id=?", A, user.id);
  }
  rig.exec("update economy_members set streak=2, best_streak=2, daily_at=?, work_at=? where guild_id=? and user_id=?", seededAt - DAY, seededAt, A, ada.id);
  ok(await rig.command("coins daily"));
  // A prize with a note goes into the log, credits balance and earned, and consumes one log id.
  rig.exec("update economy_counters set next=next+1 where guild_id=? and name='log'", A);
  rig.exec(`insert into economy_log(guild_id,id,user_id,at,kind,delta,source,note)
    select guild_id,next,?,?,'reward',75,'trivia','Quiz night' from economy_counters where guild_id=? and name='log'`, ada.id, seededAt, A);
  rig.exec("update economy_members set balance=balance+75, earned=earned+75 where guild_id=? and user_id=?", A, ada.id);

  const specs: Args[] = [
    { name: VIP, price: 300, kind: "role", economy_role: IDS.roleA, length: String(7 * DAY), description: "A week in the lounge." },
    { name: "Gold", price: 650, kind: "role", economy_role: IDS.roleC },
    { name: SHOUT, price: 100, kind: "request", reply: PRIVATE, description: SHOUT_ABOUT },
    { name: "Backstage", price: 20 }, { name: "Last print", price: 40, stock: 0 },
    { name: "Crew pin", price: 70, economy_only_for: IDS.roleB }, { name: "Old badge", price: 90 },
  ];
  // A few collectibles say what they are, as staff write them; the rest are names alone.
  const ABOUT: Record<string, string> = { Keyring: "A tiny dice keyring.", Sticker: "The server's goblin, as a sticker.", Patch: "A patch for event regulars.",
    Print: "Art from the last game night." };
  for (const name of ["Postcard", "Bookmark", "Ribbon", "Keyring", "Sticker", "Patch", "Print"]) specs.push({ name, price: 25, ...(ABOUT[name] ? { description: ABOUT[name] } : {}) });
  for (const spec of specs) await method("shop", { what: "save", item: 0, ...spec });
  const ids = (table: string): Record<string, number> => Object.fromEntries(
    rig.query<{ id: number; name: string }>(`select id, name from ${table} where guild_id=? order by id`, A).map(row => [row.name, row.id]));
  const items = ids("economy_items");
  await method("shop", { what: "show", item: items.Backstage, on: false });
  rig.exec("update economy_items set role_id=?, role_name='Steward' where guild_id=? and id=?", POWER, A, items["Old badge"]!);

  let press = 0;
  const itemPress = async (user: Person, what: "buy" | "use", name: string, price?: number) => {
    await method("item", { what, item: items[name], ...(price === undefined ? {} : { price }) }, user);
    lastPress(rig, user.id, seededAt - 600_000 + (++press * 5_000));
  };
  await itemPress(ada, "buy", MEDAL, 5000);
  await itemPress(ada, "buy", VIP, 300);
  for (const user of [ada, bo, cy, ada, bo, cy, ada]) {
    await itemPress(user, "buy", SHOUT, 100);
    await itemPress(user, "use", SHOUT);
  }
  await itemPress(ada, "buy", SHOUT, 100);
  await itemPress(ada, "buy", SHOUT, 100);
  const requestIds = rig.query<{ id: number }>("select id from economy_requests where guild_id=? order by id", A).map(row => row.id);
  assert.equal(requestIds.length, 7);
  const requests = { done: requestIds.slice(0, 2), open: requestIds.slice(2) };
  assert.equal((await method("staff", { what: "done", request: requests.done[0] })).done, "Marked done.");
  const second = requests.done[1]!;
  const [post] = rig.query<{ message_id: string }>("select message_id from economy_requests where guild_id=? and id=?", A, second);
  const pressed = ok(await rig.click(`economy:req:${second}`, { channel: IDS.spam, messageId: post!.message_id }));
  assert.ok(pressed.actions.some(action => action.type === "edit" && action.messageId === post!.message_id));
  // Jobs pay more than Odd jobs (30 to 70), and the one that needs a role pays most.
  for (const [name, low, high, extra] of [["Courier", 40, 80, {}], ["Captain", 80, 150, { economy_role: IDS.roleB }]] as const) {
    await method("staff", { what: "job", job: 0, name, low, high, lines: "Made the rounds for {coins}.", ...extra });
  }
  await method("staff", { what: "pay", economy_role: IDS.roleB, coins: 25 });
  assert.equal(rig.query("select count(*) as n from economy_members where guild_id=?", A)[0]!.n, 28);
  assertLedger(rig);
  return { seededAt, items, requests, jobs: ids("economy_jobs"), people: { ada, bo, cy, dee, others, frozen } };
}
