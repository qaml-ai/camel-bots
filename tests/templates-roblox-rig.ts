// The roblox template's test rig (templates/lib/roblox/, docs/templates/roblox.md): what Roblox knows (ctx.roblox, which
// the module reads instead of calling roblox.com), a bot of the module with a probe that reads its api and bus, and small
// readers of a Run. Nothing here changes the shared harness (tests/template-harness.ts).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { V8Exec, v8ExecBinary } from "../src/runtime/index.ts";
import { assembleTemplate, botTs } from "../src/templates/assemble.ts";
import type { RobloxLink } from "../src/app/roblox-links.ts";
import type { RobloxGroup, RobloxMembership, RobloxUser, RankChange } from "../src/app/roblox.ts";
import type { RobloxHost } from "../src/types.ts";
import { IDS, TemplateRig, textOf, type Person, type Run } from "./template-harness.ts";

export const skip = !existsSync(v8ExecBinary()) && !process.env.CI && "v8-exec is not built (npm run build:v8-exec)";
export const pool = new V8Exec({ prespawn: skip ? 0 : 1 });

export const ada: Person = { id: IDS.ada, name: "Ada" }, bo: Person = { id: IDS.bo, name: "Bo" }, cy: Person = { id: IDS.cy, name: "Cy" };
export const HOUR = 3_600_000, DAY = 24 * HOUR;
/** The test server's channels. */
export const LOG = "200000000000000041", RANKS = "200000000000000042";
/** verification's Verified role in the test bot (its double's), which is what opens the server. */
export const VERIFIED = "400000000000000016";
/** Roles the servers have, by what they are for (the rig keeps who holds what in `rig.roles`). */
export const ROLE = { linked: "400000000000000011", recruit: "400000000000000012", private: "400000000000000013", sergeant: "400000000000000014", staffSergeant: "400000000000000015" } as const;
/** The spec's group (roblox.md 13): 500 "Ace Military" and its ranks. */
export const GROUP = 500;
export const RANKS_IN_GROUP: Array<[number, string]> = [[0, "Guest"], [1, "Recruit"], [10, "Private"], [40, "Corporal"], [50, "Sergeant"], [60, "Staff Sergeant"], [200, "Lieutenant"], [254, "High Command"], [255, "Owner"]];

/**
 * What Roblox knows, as the module reads it through ctx.roblox (roblox.md 13: Ada is 10 "ada_rbx" at rank 255, Bo 20
 * "bo_rbx" at 50, Cy unlinked). Tests change it as Roblox would change: `link`, `unlink`, `join`, `leave`, `demote`, and
 * `account`/`group` for the accounts and groups it knows. A method replaced on the instance (`groups = async () => …`)
 * is what the next event calls, which is how a test makes Roblox busy or refuse.
 */
export class FakeRoblox implements RobloxHost {
  /** Roblox's accounts, by id. */
  readonly people = new Map<number, RobloxUser>();
  /** Who linked which account on camel's page: a Discord id → the link (nothing: unlinked). */
  readonly links = new Map<string, RobloxLink>();
  /** Roblox's groups, by id, with every rank (lowest first). */
  readonly groupsById = new Map<number, RobloxGroup>();
  /** Which groups each account is in, at which rank: account id → group id → rank. */
  readonly memberships = new Map<number, Map<number, number>>();
  /** Every ctx.roblox call, in order: "linked:300000000000000002", "groups:20", "setRank:500:20:60". */
  readonly calls: string[] = [];
  /** Every setRank the bot asked for, with its options (the reason, the secret's name). */
  readonly changes: Array<{ group: number; user: number; role: number; options: { reason?: string; secret?: string; guild?: string } }> = [];
  /** What setRank throws instead of changing a rank (Open Cloud's refusal, the breaker's pause, Roblox busy). */
  setRankFails: string | null = null;

  /** An account, `days` old (a year, unless said), not banned unless said. */
  account(id: number, name: string, options: { days?: number; banned?: boolean; display?: string } = {}): this {
    this.people.set(id, { id, name, displayName: options.display ?? name, verified: false, created: new Date(Date.now() - (options.days ?? 365) * DAY).toISOString(), banned: options.banned === true });
    return this;
  }

  /** A group with these ranks, `[rank, name]` (the guest's 0 named Guest when left out). */
  addGroup(id: number, name: string, ranks: Array<[number, string?]>): this {
    this.groupsById.set(id, {
      id, name, description: "", owner: null, created: "2010-01-01T00:00:00.000Z", verified: false,
      roles: ranks.map(([rank, role = rank === 0 ? "Guest" : `Rank ${rank}`]) => ({ id: id * 1000 + rank, name: role, rank, memberCount: 10 })),
    });
    return this;
  }

  /** Someone's link on camel's page: `via` oauth (Roblox's sign-in) unless said. */
  link(user: string, roblox: number, via: "oauth" | "profile" = "oauth"): this {
    const account = this.people.get(roblox);
    this.links.set(user, { id: roblox, name: account?.name ?? `rbx${roblox}`, displayName: account?.displayName ?? `Roblox ${roblox}`, via, linkedAt: new Date().toISOString() });
    return this;
  }

  unlink(user: string): this {
    this.links.delete(user);
    return this;
  }

  /** An account joins a group at a rank (Roblox's guest rank, 0: they aren't in it). */
  join(roblox: number, group: number, rank: number): this {
    const held = this.memberships.get(roblox) ?? new Map<number, number>();
    if (rank >= 1) held.set(group, rank); else held.delete(group);
    this.memberships.set(roblox, held);
    return this;
  }

  /** Their rank changes on Roblox, by hand (the sweep sees it) or however else. */
  rankOf(roblox: number, group: number): number {
    return this.memberships.get(roblox)?.get(group) ?? 0;
  }

  /** Every call whose name starts with `name`, e.g. "groups". */
  asked(name: string): string[] {
    return this.calls.filter(call => call.startsWith(`${name}:`) || call === name);
  }

  async user(idOrName: number | string): Promise<RobloxUser | null> {
    this.calls.push(`user:${idOrName}`);
    const id = Number(idOrName);
    const found = Number.isFinite(id) && String(id) === String(idOrName) ? this.people.get(id) : [...this.people.values()].find(person => person.name.toLowerCase() === String(idOrName).toLowerCase());
    return found ?? null;
  }

  async users(ids: Array<number | string>): Promise<RobloxUser[]> {
    this.calls.push(`users:${ids.join(",")}`);
    return ids.flatMap(id => this.people.get(Number(id)) ?? []);
  }

  async avatar(user: number | string): Promise<string | null> {
    this.calls.push(`avatar:${user}`);
    return `https://roblox.test/avatar/${user}.png`;
  }

  async group(group: number | string): Promise<RobloxGroup | null> {
    this.calls.push(`group:${group}`);
    return this.groupsById.get(Number(group)) ?? [...this.groupsById.values()].find(entry => entry.name.toLowerCase() === String(group).toLowerCase()) ?? null;
  }

  async groups(user: number | string): Promise<RobloxMembership[]> {
    this.calls.push(`groups:${user}`);
    const held = this.memberships.get(Number(user));
    if (!held) return [];
    return [...held].flatMap(([group, rank]) => {
      const found = this.groupsById.get(group), role = found?.roles.find(entry => entry.rank === rank);
      if (!found || !role) return [];
      return [{ group: { id: found.id, name: found.name, memberCount: 1_000, verified: found.verified }, role: { id: role.id, name: role.name, rank: role.rank } }];
    });
  }

  async game(): Promise<null> {
    this.calls.push("game");
    return null;
  }

  async linked(user: string): Promise<RobloxLink | null> {
    this.calls.push(`linked:${user}`);
    return this.links.get(user) ?? null;
  }

  async linkUrl(): Promise<string> {
    this.calls.push("linkUrl");
    return "https://bots.camelai.com/roblox/link";
  }

  /** A rank change as Open Cloud makes it: the account's membership moves, and what changed is answered. */
  async setRank(group: number | string, user: number | string, role: number | string, options: { reason?: string; secret?: string; guild?: string } = {}): Promise<RankChange> {
    const [gid, rid, to] = [Number(group), Number(user), Number(role)];
    this.calls.push(`setRank:${gid}:${rid}:${to}`);
    this.changes.push({ group: gid, user: rid, role: to, options });
    if (this.setRankFails) throw new Error(this.setRankFails);
    const found = this.groupsById.get(gid);
    const target = found?.roles.find(entry => entry.rank === to);
    if (!found || !target) throw new Error(`group ${gid} has no role at rank ${to}`);
    const from = this.rankOf(rid, gid);
    this.join(rid, gid, to);
    return { group: gid, user: rid, from: found.roles.find(entry => entry.rank === from) ?? { id: 0, name: "Guest", rank: from }, to: target, changed: from !== to };
  }

  async erlc(): Promise<never> {
    throw new Error("the roblox rig has no ER:LC");
  }

  async erlcCommand(): Promise<never> {
    throw new Error("the roblox rig has no ER:LC");
  }
}

/** Roblox as the spec's test server has it (roblox.md 13), for a test that wants the usual people and group. */
export function specRoblox(): FakeRoblox {
  return new FakeRoblox()
    .addGroup(GROUP, "Ace Military", RANKS_IN_GROUP)
    .account(10, "ada_rbx", { days: 4_000, display: "Ada Rbx" }).account(20, "bo_rbx", { days: 900, display: "Bo Rbx" })
    .join(10, GROUP, 255).join(20, GROUP, 50)
    .link(IDS.ada, 10).link(IDS.bo, 20);
}

/**
 * A module that reads roblox's api and bus as another module would (core.module("roblox"), its events): `/probe read
 * <what> [who]` answers JSON, `/probe bus <what> [who] [rank] [server]` what the bus answered (`server`: ask about
 * another server than the command's). `/probe bus sweep-rank` asks roblox:set-rank from the next core:sweep instead,
 * an event with no server, and logs what it answered. The command says which server its event is in (eventIn), as
 * core will (core.eventGuild): roblox reads core's word first.
 */
const PROBE = `import { defineModule } from "../core/index.ts";
import { emitRoblox } from "../roblox/api.ts";
import { eventIn } from "../roblox/reads.ts";
export default defineModule({
  id: "probe", title: "Probe",
  manifest: { commands: [
    { name: "read", group: "probe", description: "Read roblox's api", options: [
      { name: "what", description: "check, account, live, names, discord, bound, group, ranks", type: "string", required: true },
      { name: "who", description: "A user, or ids separated by commas", type: "string" },
    ] },
    { name: "bus", group: "probe", description: "Ask roblox's bus", options: [
      { name: "what", description: "rank, sync, verified, accepted, sweep-rank", type: "string", required: true },
      { name: "who", description: "A user", type: "string" }, { name: "rank", description: "A rank", type: "string" },
      { name: "role", description: "A role id", type: "string" }, { name: "server", description: "Another server", type: "string" },
    ] },
  ] },
  // roblox:linked is roblox's own event (roblox/api.ts: core's Events has no entry yet), so it is read untyped here.
  migrations: ["create table if not exists probe_links (id integer primary key, user_id text not null, roblox_id integer not null, first integer not null, at integer not null)"],
  on: {
    "roblox:linked": async (data, ctx) => {
      await ctx.sql.exec("insert into probe_links (user_id, roblox_id, first, at) values (?, ?, ?, ?)", data.user.id, data.account.id, data.first ? 1 : 0, Date.now());
    },
  } as never,
  async sweep(sweep, ctx, core) {
    const ask = await ctx.shared.kv.get("probe-sweep-rank");
    if (!ask) return;
    await ctx.shared.kv.delete("probe-sweep-rank");
    console.log("probe sweep-rank: " + JSON.stringify(await emitRoblox(core, "roblox:set-rank", { ...ask, reason: "a probe", from: "probe" })));
  },
  async command(event, ctx, core) {
    eventIn(event.guild);
    const guild = event.options.server ? String(event.options.server) : event.guild ?? "";
    const api = core.module("roblox");
    const what = String(event.options.what), who = String(event.options.who ?? event.user.id);
    const say = (value) => ctx.reply({ content: JSON.stringify(value === undefined ? null : value), ephemeral: true });
    if (event.name === "read") {
      if (what === "check") return say(await api.check(guild, who));
      if (what === "account") return say(await api.account(guild, who));
      if (what === "live") return say(await api.account(guild, who, { live: true }));
      if (what === "names") return say(await api.namesOf(guild, who.split(",")));
      if (what === "discord") return say(await api.discordOf(guild, Number(who)));
      if (what === "bound") return say(await api.boundRoles(guild));
      if (what === "group") return say(await api.group(guild));
      if (what === "ranks") return say(await api.ranksFromDiscord(guild));
      if (what === "links") return say(await ctx.sql.query("select user_id, roblox_id, first from probe_links order by at"));
    }
    if (event.name === "bus") {
      if (what === "sweep-rank") return say(await ctx.shared.kv.set("probe-sweep-rank", { guild, user: who, rank: String(event.options.rank), by: event.user.id }));
      if (what === "rank") return say(await emitRoblox(core, "roblox:set-rank", { guild, user: who, rank: String(event.options.rank), by: event.user.id, reason: "a probe", from: "probe" }));
      if (what === "sync") return say(await emitRoblox(core, "roblox:sync", { guild, user: who }));
      if (what === "verified") return say(await emitRoblox(core, "verification:verified", { guild, user: { id: who, name: "Someone" } }));
      if (what === "accepted") return say(await core.emit("applications:decided", { guild, number: 7, user: who, name: "Someone", position: { id: "probe", name: "Member" }, outcome: "accepted", by: event.user.id, gaveRoles: [String(event.options.role ?? "")], tookRoles: [] }));
    }
  },
});`;

/** verification's side of the seam (the module in the bot asks it for its Verified role): the role it gives opens the server. */
const verification = (role: string) => `import { defineModule } from "../core/index.ts";
export default defineModule({
  id: "verification", title: "Verification (test double)",
  api: () => ({ verifiedRole: async () => "${role}", levelOf: async () => 0 }),
});`;

/**
 * A bot of the roblox module, its probe, and (with `verification`) verification's double in front of it. `verifiedRole`:
 * the role its double says opens the server (VERIFIED, unless a test needs a role the test server has).
 * Storage stays per-server unless requested; a shipped page also gets the bot's ui export.
 */
export async function robloxBot(options: { verification?: boolean; verifiedRole?: string; storage?: "server" | "bot"; rankingServers?: readonly string[] } = {}): Promise<{ rig: TemplateRig; roblox: FakeRoblox }> {
  const { files, modules } = await assembleTemplate(["roblox"]);
  const all: Record<string, string> = { ...files, "lib/probe/index.ts": PROBE,
    "bot.ts": botTs([...modules, "probe", ...(options.verification ? ["verification"] : [])], Boolean(files["ui/roblox.tsx"]), options.storage ?? "server") };
  if (options.verification) all["lib/verification/index.ts"] = verification(options.verifiedRole ?? VERIFIED);
  // The servers the owner allows ranking in although they didn't add the bot there, as camel-builder writes them.
  if (options.rankingServers) {
    const empty = "export const RANKING_SERVERS: readonly string[] = [];";
    assert.ok(all["lib/roblox/config.ts"]?.includes(empty), "config.ts has RANKING_SERVERS");
    all["lib/roblox/config.ts"] = all["lib/roblox/config.ts"]!.replace(empty, `export const RANKING_SERVERS: readonly string[] = ${JSON.stringify(options.rankingServers)};`);
  }
  const rig = await TemplateRig.start(all, pool);
  const roblox = specRoblox();
  rig.roblox = roblox;
  // A bot's tables are made by its first event: a sweep with no server set up yet makes them and does nothing else, so a
  // test can set the server up (`setRoblox`, `bind`) before anything runs.
  ok(await rig.schedule("core:sweep"));
  return { rig, roblox };
}

export const ok = (run: Run): Run => { assert.equal(run.outcome.ok, true, `${run.outcome.error ?? ""}\n${run.logs.join("\n")}`); return run; };
/** What the run answered (its last reply, else the card it edited in place), as text. */
export function answer(run: Run): string {
  ok(run);
  const shown = [...run.actions].reverse();
  const said = shown.find(action => action.type === "reply") ?? shown.find(action => action.type === "edit") ?? shown.find(action => action.type === "send");
  assert.ok(said && "message" in said, "the run said nothing");
  return textOf(said.message);
}
/** What the run sent to a channel (a log line's text), joined. */
export function sent(run: Run, channel: string): string {
  return run.actions.flatMap(action => (action.type === "send" && action.channel === channel ? [textOf(action.message)] : [])).join("\n");
}
export const called = (run: Run, method: string) => run.calls.filter(call => call.method === method).map(call => call.args);
/** The roles someone holds in the test server. */
export const held = (rig: TemplateRig, user: string): string[] => [...(rig.roles.get(user) ?? [])].sort();

/** The module's settings for a server: the ones given, changed; the rest as they were (or their defaults). */
export const setRoblox = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) => {
  const [row] = rig.queryIn<{ value: string }>(guild, "select value from core_settings where guild = ? and module = 'roblox'", guild);
  const merged = { ...(row ? JSON.parse(row.value) as Record<string, unknown> : {}), ...values };
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'roblox', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(merged));
};
/** core's own settings: the staff roles and the time zone. */
export const setCore = (rig: TemplateRig, values: Record<string, unknown>, guild: string = IDS.guildA) =>
  rig.execIn(guild, "insert into core_settings (guild, module, value) values (?, 'core', ?) on conflict (guild, module) do update set value = excluded.value", guild, JSON.stringify(values));
/** A bind, as setup's Roles page keeps it. */
export const bind = (rig: TemplateRig, values: { kind?: "rank" | "group" | "guest" | "linked"; group_id?: number; group_name?: string; min_rank?: number; max_rank?: number; role_id: string }, guild: string = IDS.guildA) =>
  rig.execIn(guild, `insert into roblox_binds (guild_id, id, kind, group_id, group_name, min_rank, max_rank, role_id, made, by, at)
    values (?, (select coalesce(max(id), 0) + 1 from roblox_binds where guild_id = ?), ?, ?, ?, ?, ?, ?, 0, 'test', ?)`,
  guild, guild, values.kind ?? "rank", values.group_id ?? GROUP, values.group_name ?? "Ace Military", values.min_rank ?? 0, values.max_rank ?? values.min_rank ?? 0, values.role_id, Date.now());
/** The server's row about someone. */
export const person = (rig: TemplateRig, user: string, guild: string = IDS.guildA) =>
  rig.queryIn<Record<string, string | number | null>>(guild, "select * from roblox_people where guild_id = ? and user_id = ?", guild, user)[0];
/** A server's setup row. */
export const server = (rig: TemplateRig, guild: string = IDS.guildA) =>
  rig.queryIn<Record<string, string | number>>(guild, "select * from roblox_servers where guild_id = ?", guild)[0];
/** The problems core keeps for the module (what /settings shows). */
export const problems = (rig: TemplateRig, guild: string = IDS.guildA) =>
  rig.queryIn<{ purpose: string; detail: string }>(guild, "select purpose, detail from core_problems where guild = ? and module = 'roblox' order by purpose", guild);
/** The queued checks: their user ids (from the job's data). */
export const queued = (rig: TemplateRig) =>
  rig.query<{ data: string }>("select data from core_queue where module = 'roblox' and kind = 'check' order by id").map(row => JSON.parse(row.data) as { user: string });

/** A press of one of the member's buttons (Verify, Update, Done): the 5 s cooldown between presses is cleared first. */
export async function press(rig: TemplateRig, user: Person = bo, customId = "roblox:me", run?: Run): Promise<Run> {
  rig.exec("delete from core_cooldowns");
  return rig.click(customId, { ...(run ? { messageId: rig.lastMessageId(run) } : {}), user });
}

/** Fire core's timer until the queue is empty (each run is checked): the queued checks done, in order. */
export async function drain(rig: TemplateRig, most = 6): Promise<Run[]> {
  const runs: Run[] = [];
  for (let i = 0; i < most; i++) {
    if (!rig.alarms.has("core:timer")) break;
    const run = await rig.alarm();
    if (!run) break;
    ok(run);
    runs.push(run);
    if (!rig.query("select id from core_queue where module = 'roblox'").length) break;
  }
  return runs;
}

/** A check as another module reads it (`check(guild, user)`), through the probe. */
export async function check(rig: TemplateRig, user: string): Promise<{ ok: boolean; why?: string; text?: string; account?: Record<string, unknown> }> {
  return JSON.parse(answer(await rig.command("probe read", { what: "check", who: user })));
}
