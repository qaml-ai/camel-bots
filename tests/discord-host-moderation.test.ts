// ctx.discord's moderation and roles (src/discord/host.ts, manage.ts): the manifest capabilities, the bot's own servers
// only, the audit log's reason, once per key across a retried handler (discord_actions), Discord's refusals said plainly,
// the per-bot rate, the roles a bot made (and only those) to edit and delete, and made channels' overwrites, against
// Discord faked at its HTTP boundary.
import { test, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import type { BotEvent, MessageEvent } from "../src/types.ts";
import { MemoryBotDirectory } from "../src/discord/directory.ts";
import { DiscordBotHost, HostError, SendLimiter, createLimiter, moderationLimiter } from "../src/discord/host.ts";
import { BOT_PERMISSIONS, MANAGE_ROLE_PERMISSIONS, MODERATION_PERMISSIONS, ROLE_PERMISSIONS, botPermissions } from "../src/discord/install.ts";
import type { BreakerLimits } from "../src/discord/breaker.ts";
import { MANAGE_LIMITS, MEMBER_ALLOW } from "../src/discord/manage.ts";
import { DiscordRest } from "../src/discord/rest.ts";
import { ThreadMap } from "../src/discord/threads.ts";
import { FakeRest, snowflake, type RecordedRequest } from "./discord/fakes.ts";
import { resetDiscordGuard } from "../src/discord/invalid-requests.ts";

const APP = "500000000000000001";
const ME = "500000000000000009";
const GUILD = "100000000000000001";
const OTHER_GUILD = "100000000000000002";
const BOUND = "200000000000000001";
const ANA = "300000000000000001";
const BO = "300000000000000002";
const OWNER = "300000000000000003";
const STAFF = "400000000000000001";
const BOT_ROLE = "400000000000000002";

const fake = await new FakeRest().start();
after(() => fake.stop());
const rest = new DiscordRest({ token: "t", baseUrl: fake.url, timeoutMs: 10_000, maxRetries: 0 });

/** What the fake Discord holds: members (with their roles), bans and roles. */
let members: Map<string, { roles: string[]; until: string | null }>;
let bans: Set<string>;
let roles: Map<string, { id: string; name: string; position: number; managed?: boolean; color?: number }>;
let override: ((req: RecordedRequest) => ReturnType<typeof fake.handler>) | null;

const missing = (code: number, message: string) => ({ status: 404, body: { code, message } });

beforeEach(() => {
  // A test's refusals aren't the next test's (invalid-requests.ts remembers them for the same request).
  resetDiscordGuard();
  fake.requests.length = 0;
  override = null;
  members = new Map([[ANA, { roles: [], until: null }], [BO, { roles: [STAFF], until: null }], [OWNER, { roles: [], until: null }]]);
  bans = new Set();
  roles = new Map([
    [GUILD, { id: GUILD, name: "@everyone", position: 0 }],
    [STAFF, { id: STAFF, name: "Staff", position: 2 }],
    [BOT_ROLE, { id: BOT_ROLE, name: "camel", position: 3, managed: true }],
  ]);
  fake.handler = (req) => {
    const out = override?.(req);
    if (out) return out;
    const path = req.path.split("?")[0]!;
    if (req.method === "GET" && path === "/users/@me") return { body: { id: ME, username: "camel", bot: true } };
    // The server's owner is above everyone: Discord refuses as for a missing permission.
    if (path.includes(`/${OWNER}`) && req.method !== "GET") return { status: 403, body: { code: 50013, message: "Missing Permissions" } };
    let m = /^\/guilds\/\d+\/members\/(\d+)$/.exec(path);
    if (m) {
      const member = members.get(m[1]!);
      if (!member) return missing(10007, "Unknown Member");
      if (req.method === "DELETE") { members.delete(m[1]!); return { status: 204 }; }
      if (req.method === "PATCH") { member.until = req.body.communication_disabled_until; return { body: {} }; }
      return { body: { user: { id: m[1], username: "ana", global_name: "Ana" }, nick: null, roles: member.roles, joined_at: "2026-01-02T03:04:05.000Z", communication_disabled_until: member.until } };
    }
    if ((m = /^\/guilds\/\d+\/members\/(\d+)\/roles\/(\d+)$/.exec(path))) {
      const member = members.get(m[1]!);
      if (!member) return missing(10007, "Unknown Member");
      if (!roles.has(m[2]!)) return missing(10011, "Unknown Role");
      if (roles.get(m[2]!)!.managed) return { status: 403, body: { code: 50013, message: "Missing Permissions" } };
      member.roles = req.method === "PUT" ? [...new Set([...member.roles, m[2]!])] : member.roles.filter((r) => r !== m![2]);
      return { status: 204 };
    }
    if ((m = /^\/guilds\/\d+\/bans\/(\d+)$/.exec(path))) {
      if (req.method === "PUT") { bans.add(m[1]!); members.delete(m[1]!); return { status: 204 }; }
      return bans.delete(m[1]!) ? { status: 204 } : missing(10026, "Unknown Ban");
    }
    if (/^\/guilds\/\d+\/roles$/.test(path)) {
      if (req.method === "GET") return { body: [...roles.values()] };
      // Positions: Discord refuses one at or above the bot's own role.
      if (req.method === "PATCH") {
        for (const { id, position } of req.body as Array<{ id: string; position: number }>) {
          if (position >= roles.get(BOT_ROLE)!.position) return { status: 403, body: { code: 50013, message: "Missing Permissions" } };
          roles.get(id)!.position = position;
        }
        return { body: [...roles.values()] };
      }
      const id = fake.nextId();
      roles.set(id, { id, name: req.body.name, position: 1, color: req.body.color });
      return { body: { id } };
    }
    if ((m = /^\/guilds\/\d+\/roles\/(\d+)$/.exec(path))) {
      const role = roles.get(m[1]!);
      if (!role) return missing(10011, "Unknown Role");
      if (req.method === "DELETE") { roles.delete(m[1]!); return { status: 204 }; }
      if (req.method === "PATCH") { Object.assign(role, req.body); return { body: role }; }
      return { body: role };
    }
    return undefined;
  };
});

const directory = new MemoryBotDirectory();
await directory.upsertBot({ id: "mod1", name: "mod" });
await directory.upsertBot({ id: "rex1", name: "rex" });
await directory.bind("mod1", GUILD, [BOUND]);
await directory.bind("rex1", GUILD, ["200000000000000003"]);

const messageEvent = (fields: Partial<MessageEvent> = {}): MessageEvent => ({
  kind: "message", bot: "mod1", guild: GUILD, channel: BOUND, user: { id: ANA, name: "Ana" }, at: Date.now(),
  message: { id: snowflake(), content: "!ban", mentionsBot: true }, ...fields,
});
const all = { channels: true, history: true, moderation: true, roles: true };
type Capabilities = Partial<typeof all> & { manageRoles?: boolean };
const host = (event: BotEvent = messageEvent(), options: { capabilities?: Capabilities; moderation?: SendLimiter; logs?: string[] } = {}) =>
  new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event, maxActionsPerEvent: 100,
    capabilities: options.capabilities ?? all, createLimiter: createLimiter(), moderationLimiter: options.moderation ?? new SendLimiter({ limit: 1000, windowMs: 60_000 }),
    threads: new ThreadMap(), ...(options.logs ? { log: (message: string) => options.logs!.push(message) } : {}),
  });
const refused = (pattern: RegExp) => (e: unknown) => e instanceof HostError && pattern.test(e.message);
const writes = () => fake.requests.filter((r) => r.method !== "GET");
const reason = (r: RecordedRequest) => decodeURIComponent(String(r.headers["x-audit-log-reason"]));

test("without the manifest's capability nothing reaches Discord: moderation for kicks and bans, roles for roles, either to list roles; one member needs none", async () => {
  const none = host(messageEvent(), { capabilities: { channels: true } });
  await assert.rejects(none.kick(GUILD, BO, {}), refused(/kick needs `moderation: true` in the bot's manifest/));
  await assert.rejects(none.ban(GUILD, BO, {}), refused(/moderation: true/));
  await assert.rejects(none.timeout(GUILD, BO, 60, {}), refused(/moderation: true/));
  await assert.rejects(none.addRole(GUILD, BO, STAFF, {}), refused(/addRole needs `roles: true`/));
  await assert.rejects(none.createRole({ name: "x" }), refused(/roles: true/));
  await assert.rejects(none.listRoles(GUILD), refused(/listRoles needs `roles: true` or `moderation: true`/));
  // Overwrites need both channels and roles.
  await assert.rejects(host(messageEvent(), { capabilities: { roles: true } }).setPermissions(BOUND, { user: ANA }, null), refused(/setPermissions needs `channels: true`/));
  await assert.rejects(none.setPermissions(BOUND, { user: ANA }, null), refused(/setPermissions needs `roles: true`/));
  assert.equal(fake.requests.length, 0);
  // Either capability lists roles. One member needs no capability (Discord asks no permission or intent for it).
  assert.equal((await host(messageEvent(), { capabilities: { moderation: true } }).listRoles(GUILD)).length, 3);
  assert.deepEqual((await host(messageEvent(), { capabilities: {} }).fetchMember(GUILD, BO))?.roles, [STAFF]);
});

test("kick, ban, unban and timeout: Discord's calls, the bot and its reason in the audit log, and its logs", async () => {
  const logs: string[] = [];
  const h = host(messageEvent(), { logs });
  await h.kick(GUILD, ANA, { reason: "spam links" });
  await h.ban(GUILD, BO, { reason: "raid", deleteMessageSeconds: 3600 });
  await h.unban(GUILD, BO, {});
  members.set(ANA, { roles: [], until: null });
  await h.timeout(GUILD, ANA, 600, { reason: "cool off" });
  const until = members.get(ANA)!.until!;
  assert.ok(Math.abs(Date.parse(until) - (Date.now() + 600_000)) < 5_000);
  await h.timeout(GUILD, ANA, null, {});
  assert.equal(members.get(ANA)!.until, null);
  assert.deepEqual(writes().map((r) => `${r.method} ${r.path}`), [
    `DELETE /guilds/${GUILD}/members/${ANA}`, `PUT /guilds/${GUILD}/bans/${BO}`, `DELETE /guilds/${GUILD}/bans/${BO}`,
    `PATCH /guilds/${GUILD}/members/${ANA}`, `PATCH /guilds/${GUILD}/members/${ANA}`,
  ]);
  assert.deepEqual(writes().map(reason), ["camel bot mod (mod1): spam links", "camel bot mod (mod1): raid", "camel bot mod (mod1)", "camel bot mod (mod1): cool off", "camel bot mod (mod1)"]);
  assert.deepEqual(fake.find("PUT", `/guilds/${GUILD}/bans/${BO}`)[0]!.body, { delete_message_seconds: 3600 });
  assert.deepEqual(logs, [
    `kicked user ${ANA} from server ${GUILD} (reason: spam links)`,
    `banned user ${BO} from server ${GUILD}, deleting 3600 s of their messages (reason: raid)`,
    `unbanned user ${BO} in server ${GUILD}`,
    `timed out user ${ANA} in server ${GUILD} until ${until} (reason: cool off)`,
    `lifted user ${ANA}'s timeout in server ${GUILD}`,
  ]);
  // The ledger keeps each, done.
  assert.deepEqual([...directory.actions.get("mod1")!.values()].slice(-5).map((a) => [a.action, a.target, a.done]), [
    ["kick", ANA, true], ["ban", BO, true], ["unban", BO, true], ["timeout", ANA, true], ["untimeout", ANA, true],
  ]);
});

test("only in the bot's own servers, never on its app, and arguments checked before Discord hears of it", async () => {
  const h = host();
  await assert.rejects(h.ban(OTHER_GUILD, ANA, {}), refused(/only in servers it is added to/));
  await assert.rejects(h.kick(GUILD, ME, {}), refused(/can't kick its own app/));
  await assert.rejects(h.ban(GUILD, "nope", {}), refused(/user must be a Discord id/));
  await assert.rejects(h.ban(GUILD, ANA, { deleteMessageSeconds: 604_801 }), refused(/deleteMessageSeconds must be 0-604800/));
  await assert.rejects(h.kick(GUILD, ANA, { reason: "x".repeat(401) }), refused(/reason is 400 characters at most/));
  await assert.rejects(h.timeout(GUILD, ANA, 29 * 86_400, {}), refused(/28 days at most/));
  await assert.rejects(h.timeout(GUILD, ANA, "tomorrow", {}), refused(/ISO time/));
  await assert.rejects(h.addRole(GUILD, ANA, GUILD, {}), refused(/@everyone/));
  await assert.rejects(h.createRole({ name: "x", permissions: ["administrator" as "view"] }), refused(/permissions must be a list of view, send/));
  await assert.rejects(h.createRole({ name: "x", color: 0x1000000 }), refused(/color must be 0xRRGGBB/));
  assert.equal(writes().length, 0);
});

test("a retried handler does each action once; one Discord refused is tried again; a kick whose answer was lost is done", async () => {
  const event = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000301" });
  await host(event).ban(GUILD, ANA, { reason: "raid" });
  await host(event).ban(GUILD, ANA, { reason: "raid" });
  assert.equal(fake.find("PUT", `/guilds/${GUILD}/bans/${ANA}`).length, 1);
  // Each action has its place in the handler: a second ban in the same handler is a second action.
  const twice = host(messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000302" }));
  await twice.ban(GUILD, BO, {});
  await twice.ban(GUILD, BO, {});
  assert.equal(fake.find("PUT", `/guilds/${GUILD}/bans/${BO}`).length, 2);

  // Refused: forgotten, so the retry asks again.
  const refusedEvent = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000303" });
  override = (req) => (req.method === "DELETE" ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(host(refusedEvent).kick(GUILD, OWNER, {}), refused(/won't let the bot kick that member/));
  override = null;
  // Past the 30 s the guard remembers Discord's refusal for (invalid-requests.ts): here, the ledger's part.
  resetDiscordGuard();
  await assert.rejects(host(refusedEvent).kick(GUILD, OWNER, {}), refused(/won't let the bot kick that member/));
  assert.equal(fake.find("DELETE", `/guilds/${GUILD}/members/${OWNER}`).length, 2);

  // The first run's kick went through but its answer never came (its row is there, not done): the member is gone on
  // the retry, which is as good as done.
  const lost = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000304" });
  override = (req) => (req.method === "DELETE" ? (members.delete(BO), { status: 500, body: {} }) : undefined);
  await assert.rejects(host(lost).kick(GUILD, BO, {}));
  override = null;
  const logs: string[] = [];
  await host(lost, { logs }).kick(GUILD, BO, {});
  assert.deepEqual(logs, [`kicked user ${BO} from server ${GUILD}`]);
  // Without a retry, a member who isn't there is said so.
  await assert.rejects(host().kick(GUILD, BO, {}), refused(/isn't a member of this server/));
});

test("Discord's refusals said plainly: the permission, the role hierarchy, and the grant link for what the bot asks", async () => {
  const h = host(messageEvent(), { capabilities: { moderation: true, roles: true } });
  await assert.rejects(h.ban(GUILD, OWNER, {}), (e: unknown) => e instanceof HostError
    && /Discord won't let the bot ban that user: its app needs the Ban Members permission in this server, and its app's highest role must be above the member's/.test(e.message)
    && /Nobody can do this to the server's owner/.test(e.message) && /Server Settings > Roles/.test(e.message)
    && e.message.includes(`permissions=${BOT_PERMISSIONS | MODERATION_PERMISSIONS | ROLE_PERMISSIONS}`) && e.message.includes(`guild_id=${GUILD}`));
  override = (req) => (req.method === "PUT" ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(h.ban(GUILD, ANA, {}), refused(/ban that user: its app needs the Ban Members permission/));
  override = null;
  await assert.rejects(h.addRole(GUILD, ANA, BOT_ROLE, {}), refused(/give that role to that member: its app needs the Manage Roles permission/));
  await assert.rejects(h.timeout(GUILD, OWNER, 60, {}), refused(/time out that member: its app needs the Timeout Members \(Moderate Members\) permission/));
  await assert.rejects(h.unban(GUILD, ANA, {}), refused(/isn't banned in this server/));
  await assert.rejects(h.addRole(GUILD, ANA, "400000000000000099", {}), refused(/role isn't in this server/));
  await assert.rejects(h.addRole(GUILD, "300000000000000099", STAFF, {}), refused(/isn't a member of this server/));
  override = (req) => (req.method === "POST" ? { status: 400, body: { code: 30005, message: "Maximum number of guild roles reached (250)" } } : undefined);
  await assert.rejects(h.createRole({ name: "full" }), refused(/as many roles as Discord allows/));
  override = (req) => (req.method === "PATCH" ? { status: 400, body: { code: 50035, message: "Invalid Form Body" } } : undefined);
  await assert.rejects(h.timeout(GUILD, ANA, 60, {}), refused(/Discord refused it: 400 \(50035\) Invalid Form Body/));
  // Nothing refused is left in the ledger as done.
  assert.ok([...directory.actions.get("mod1")!.values()].every((a) => a.done));
});

test("rates: 120 moderation and role actions a minute per bot, across its events", async () => {
  const limiter = moderationLimiter();
  for (let i = 0; i < MANAGE_LIMITS.moderationPerMinute; i++) await host(messageEvent(), { moderation: limiter }).addRole(GUILD, ANA, STAFF, {});
  await assert.rejects(host(messageEvent(), { moderation: limiter }).ban(GUILD, ANA, {}), refused(/slow down: a bot can make 120 moderation and role actions per 60 s/));
  // Another bot has its own.
  await host(messageEvent({ bot: "rex1", channel: "200000000000000003" }), { moderation: limiter }).addRole(GUILD, ANA, STAFF, {});
  // Reading roles and members doesn't count.
  await host(messageEvent(), { moderation: limiter }).listRoles(GUILD);
});

test("roles: given and taken; made once per key; only the bot's own edited and deleted; listed highest first; members read", async () => {
  const logs: string[] = [];
  const event = messageEvent({ delivery: "shared:MESSAGE_CREATE:900000000000000401" });
  const h = host(event, { logs });
  const { id } = await h.createRole({ name: "Verified", color: 0x2ecc71, hoist: true, permissions: ["view", "send", "history"] });
  assert.deepEqual(fake.find("POST", `/guilds/${GUILD}/roles`)[0]!.body, { name: "Verified", color: 0x2ecc71, hoist: true, permissions: String((1n << 10n) | (1n << 11n) | (1n << 16n)) });
  assert.equal((await host(event).createRole({ name: "Verified" })).id, id, "a retried handler gets the first run's role");
  assert.equal(fake.find("POST", `/guilds/${GUILD}/roles`).length, 1);

  await h.addRole(GUILD, ANA, id, { reason: "passed verification" });
  assert.deepEqual(members.get(ANA)!.roles, [id]);
  await h.removeRole(GUILD, ANA, id, {});
  assert.deepEqual(members.get(ANA)!.roles, []);
  // Any role Discord allows, not only its own.
  await h.addRole(GUILD, ANA, STAFF, {});
  await h.editRole(id, { name: "Member", mentionable: true });
  assert.deepEqual(fake.find("PATCH", `/guilds/${GUILD}/roles/${id}`)[0]!.body, { name: "Member", mentionable: true });
  await assert.rejects(h.editRole(STAFF, { name: "mine" }), refused(/takes a role the bot made \(createRole\)/));
  await assert.rejects(h.deleteRole(STAFF), refused(/takes a role the bot made/));
  await assert.rejects(h.editRole(id, {}), refused(/editRole takes name, color/));
  // Its place among the roles (#302): Discord's own call; one at or above the bot's role is refused.
  await h.editRole(id, { position: 2 });
  assert.deepEqual(fake.find("PATCH", `/guilds/${GUILD}/roles`).map((r) => r.body), [[{ id, position: 2 }]]);
  assert.equal(fake.find("PATCH", `/guilds/${GUILD}/roles/${id}`).length, 1, "a move alone edits nothing else");
  await assert.rejects(h.editRole(id, { position: 3 }), HostError);
  await assert.rejects(h.editRole(id, { position: 0 }), refused(/position must be a whole number from 1/));
  await assert.rejects(h.editRole(id, { position: 1.5 }), refused(/position must be a whole number/));
  // Another bot (same app, same server) can't touch it; a role id is never a channel.
  const rex = host(messageEvent({ bot: "rex1", channel: "200000000000000003" }));
  await assert.rejects(rex.deleteRole(id), refused(/takes a role the bot made/));
  await assert.rejects(h.send(id, "hi"), refused(/only use the channels/));

  assert.deepEqual((await h.listRoles(GUILD)).map((r) => [r.name, r.managed]), [["camel", true], ["Staff", false], ["Member", false], ["@everyone", false]]);
  assert.deepEqual(await h.fetchMember(GUILD, ANA), { id: ANA, name: "Ana", avatar: avatarUrl({ id: ANA }), bot: false, roles: [STAFF], joinedAt: Date.parse("2026-01-02T03:04:05.000Z") });
  assert.equal(await h.fetchMember(GUILD, "300000000000000099"), null);

  await h.deleteRole(id);
  assert.equal(roles.has(id), false);
  assert.equal(await directory.createdChannel("mod1", id), null);
  await assert.rejects(h.deleteRole(id), refused(/takes a role the bot made/));
  assert.deepEqual(logs.map((l) => l.split(" ").slice(0, 2).join(" ")), ["made role", "gave role", "took role", "gave role", "edited role", "edited role", "deleted role"]);
});

test("a role deleted in Discord already is as good as deleted; 50 live roles per server", async () => {
  const h = host();
  const { id } = await h.createRole({ name: "temp" });
  roles.delete(id);
  await h.deleteRole(id);
  assert.equal(await directory.createdChannel("mod1", id), null);
  const room = new MemoryBotDirectory();
  await room.upsertBot({ id: "mod1", name: "mod" });
  await room.bind("mod1", GUILD, [BOUND]);
  const full = new DiscordBotHost({ rest, applicationId: APP, directory: room, limiter: new SendLimiter({ limit: 1000 }), event: messageEvent(), maxActionsPerEvent: 100, capabilities: all,
    createLimiter: new SendLimiter({ limit: 1000 }), moderationLimiter: new SendLimiter({ limit: 1000 }) });
  for (let i = 0; i < MANAGE_LIMITS.liveRoles; i++) await full.createRole({ name: `r${i}` });
  await assert.rejects(full.createRole({ name: "one more" }), refused(/at most 50 roles it made in a server: delete some first/));
});

test("a made channel's overwrites, with roles: members in and out, a role's permissions; never @everyone, a bot role or the app", async () => {
  const channels = new Map<string, { id: string; type: number; guild_id: string; name: string }>();
  const base = fake.handler;
  fake.handler = (req) => {
    const out = override?.(req);
    if (out) return out;
    const path = req.path.split("?")[0]!;
    if (req.method === "POST" && path === `/guilds/${GUILD}/channels`) { const id = fake.nextId(); channels.set(id, { id, type: 0, guild_id: GUILD, name: req.body.name }); return { body: { id } }; }
    if (req.method === "GET" && channels.has(path.split("/")[2]!) && /^\/channels\/\d+$/.test(path)) return { body: channels.get(path.split("/")[2]!) };
    if (/^\/channels\/\d+\/permissions\/\d+$/.test(path)) return { status: 204 };
    return base(req);
  };
  const logs: string[] = [];
  const h = host(messageEvent(), { logs });
  const { id } = await h.createChannel({ name: "ticket-9", members: [ANA] });
  await h.addMember(id, BO);
  assert.deepEqual(fake.find("PUT", `/channels/${id}/permissions/${BO}`)[0]!.body, { type: 1, allow: String(MEMBER_ALLOW), deny: "0" });
  await h.removeMember(id, BO);
  assert.equal(fake.find("DELETE", `/channels/${id}/permissions/${BO}`).length, 1);
  await h.setPermissions(id, { role: STAFF }, { allow: ["view", "send", "history"], deny: ["attach"] });
  assert.deepEqual(fake.find("PUT", `/channels/${id}/permissions/${STAFF}`)[0]!.body, { type: 0, allow: String(MEMBER_ALLOW), deny: String(1n << 15n) });
  await h.setPermissions(id, { user: ANA }, null);
  // Discord lets the app give only what it has itself: said, with the grant link.
  override = (req) => (req.method === "PUT" && /\/permissions\//.test(req.path) ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined);
  await assert.rejects(h.setPermissions(id, { role: STAFF }, { allow: ["manageMessages"] }),
    refused(/won't let the bot change that channel's permissions: its app needs the Manage Roles permission in this server, and can allow or deny only the permissions it has itself/));
  override = null;
  await assert.rejects(h.setPermissions(id, { role: GUILD }, { deny: ["view"] }), refused(/@everyone/));
  await assert.rejects(h.setPermissions(id, { role: BOT_ROLE }, { allow: ["view"] }), refused(/bot or an integration/));
  await assert.rejects(h.setPermissions(id, { user: ME }, { deny: ["view"] }), refused(/its app's own/));
  await assert.rejects(h.setPermissions(id, { user: ANA }, { allow: ["kick" as "view"] }), refused(/allow must be a list of view/));
  await assert.rejects(h.setPermissions(BOUND, { user: ANA }, null), refused(/a channel the bot made/));
  // Without roles, a channel's members are still fixed.
  await assert.rejects(host(messageEvent(), { capabilities: { channels: true } }).addMember(id, BO), refused(/when the manifest has `roles: true` too/));
  assert.equal(logs.length, 4);
  fake.handler = base;
});

test("a bot asks its servers for what it declares: Kick, Ban and Moderate Members for moderation, Manage Roles for roles", () => {
  assert.equal(botPermissions({}), BOT_PERMISSIONS);
  const moderation = botPermissions({ moderation: true });
  for (const bit of [1n, 2n, 40n]) assert.ok(moderation & (1n << bit), `bit ${bit}`);
  assert.equal(moderation & (1n << 28n), 0n);
  const both = botPermissions({ moderation: true, roles: true });
  assert.equal(both, BOT_PERMISSIONS | MODERATION_PERMISSIONS | ROLE_PERMISSIONS);
  assert.ok(botPermissions({ roles: true }) & (1n << 28n));
  // Never Administrator or Manage Server.
  for (const bit of [3n, 5n]) assert.equal(botPermissions({ channels: true, moderation: true, roles: true }) & (1n << bit), 0n);
});

test("manageRoles: editRole and deleteRole take any role in its servers, never @everyone or a bot's; Discord's refusals said", async () => {
  const logs: string[] = [];
  const h = host(messageEvent(), { capabilities: { manageRoles: true }, logs });
  await h.editRole(STAFF, { name: "Moderators", color: 0x3498db });
  assert.deepEqual(fake.find("PATCH", `/guilds/${GUILD}/roles/${STAFF}`)[0]!.body, { name: "Moderators", color: 0x3498db });
  await assert.rejects(h.editRole(GUILD, { name: "all" }), refused(/@everyone can't be edited or deleted by a bot/));
  await assert.rejects(h.deleteRole(BOT_ROLE), refused(/belongs to a bot or an integration/));
  await assert.rejects(h.deleteRole("400000000000000099"), refused(/deleteRole takes a role in a server the bot is added to/));
  // Above the bot's own role: Discord refuses it, said as its refusal.
  override = (req) => req.method === "DELETE" ? { status: 403, body: { code: 50013, message: "Missing Permissions" } } : undefined;
  await assert.rejects(h.deleteRole(STAFF), refused(/won't let the bot delete that role: its app needs the Manage Roles permission/));
  override = null;
  // Its owner moves the role, and past the 30 s the guard remembers the refusal for (invalid-requests.ts), it works.
  resetDiscordGuard();
  await h.deleteRole(STAFF);
  assert.equal(roles.has(STAFF), false);
  assert.equal(await directory.destroyed("mod1", ["deleteServerRole"], 600_000), 1, "in the ledger as a role it didn't make");
  assert.deepEqual(logs, [`edited role ${STAFF} in server ${GUILD}`, `deleted role ${STAFF} in server ${GUILD}`]);
  // Without it, only its own; with `roles` alone the refusal says what to add.
  roles.set(STAFF, { id: STAFF, name: "Staff", position: 2 });
  await assert.rejects(host().deleteRole(STAFF), refused(/takes a role the bot made \(createRole\); any role in its servers needs `manageRoles: true`/));
  await assert.rejects(host(messageEvent(), { capabilities: { moderation: true } }).deleteRole(STAFF), refused(/deleteRole needs `roles: true` or `manageRoles: true`/));
  assert.equal(botPermissions({ manageRoles: true }), BOT_PERMISSIONS | MANAGE_ROLE_PERMISSIONS);
});

test("the moderation breaker counts roles deleted that the bot didn't make; its own aren't counted", async () => {
  await directory.upsertBot({ id: "wipe2", name: "wipe" });
  await directory.bind("wipe2", GUILD, [BOUND]);
  const breaker: BreakerLimits = { windowMin: 10, cooloffMin: 30, max: { members: 20, channels: 5, roles: 2, expressions: 2, events: 2, messages: 500, joins: 50, voice: 60, ranks: 60, erlc: 20 } };
  const h = () => new DiscordBotHost({
    rest, applicationId: APP, directory, limiter: new SendLimiter({ limit: 1000 }), event: messageEvent({ bot: "wipe2", delivery: snowflake() }), maxActionsPerEvent: 100,
    capabilities: { roles: true, manageRoles: true }, createLimiter: createLimiter(), moderationLimiter: new SendLimiter({ limit: 1000, windowMs: 60_000 }), breaker,
  });
  for (let n = 0; n < 4; n++) await h().deleteRole((await h().createRole({ name: `temp-${n}` })).id);
  const server = ["400000000000000011", "400000000000000012", "400000000000000013"];
  for (const id of server) roles.set(id, { id, name: id, position: 1 });
  await h().deleteRole(server[0]!);
  await h().deleteRole(server[1]!);
  await assert.rejects(h().deleteRole(server[2]!), refused(/^camel bots stopped this bot's .*deletes of roles.* for 30 more min .*: more than 2 roles deleted in 10 minutes/));
  assert.ok(roles.has(server[2]!));
  assert.deepEqual([(await directory.breaker("wipe2"))?.kind, (await directory.breaker("wipe2"))?.count], ["roles", 3]);
});
