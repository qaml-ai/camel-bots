import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { test } from "node:test";
import { migrate } from "../src/db.ts";
import { Teams, botPrincipal, botVisibleSql, requireBotAccess, type BotAction, type OwnershipTransition } from "../src/app/teams.ts";
import { ApiError, matcher, type Route } from "../src/api/http.ts";
import { registerTeamRoutes, TeamTransfer } from "../src/api/teams.ts";
import type { Session } from "../src/api/auth.ts";
import { testDatabase } from "./storage-helpers.ts";

let nextUser = 600000000000000000n;
async function fixture() {
  const { pool } = await testDatabase();
  const db = pool();
  const users = { alice: String(++nextUser), bob: String(++nextUser), cara: String(++nextUser), dan: String(++nextUser) };
  for (const [name, id] of Object.entries(users)) await db.query("insert into users(id,name) values($1,$2)", [id, name]);
  const moves: OwnershipTransition[] = [];
  const teams = new Teams(db, { beforeMove: async move => { moves.push(move); } });
  const team = await teams.create(users.alice, "Our bots");
  const invite = async (person: string, role: "admin" | "member" = "member") => {
    const invitation = await teams.invite(users.alice, team.id, { userId: person, role });
    return teams.accept(person, invitation.token);
  };
  const bot = async () => {
    const id = `bot-${randomUUID()}`;
    await db.query("insert into discord_bots(bot,name) values($1,'Helper')", [id]);
    await db.query("insert into app_bots(bot,owner) values($1,$2)", [id, users.alice]);
    return id;
  };
  return { db, teams, team, users, invite, bot, moves };
}

const forbidden = (error: unknown) => error instanceof ApiError && error.status === 403;
const missing = (error: unknown) => error instanceof ApiError && error.status === 404;

test("migration preserves personal bots and records their creator; ownership remains exclusive", async () => {
  const { pool } = await testDatabase({ upTo: "202611042132" });
  const db = pool();
  await db.query("insert into users(id,name) values('before','Before')");
  await db.query("insert into discord_bots(bot,name) values('old-bot','Old bot')");
  await db.query("insert into app_bots(bot,owner) values('old-bot','before')");
  await migrate(db);
  assert.deepEqual((await db.query("select owner,created_by,team_id from app_bots where bot='old-bot'")).rows[0], { owner: "before", created_by: "before", team_id: null });
  assert.equal((await botPrincipal(db, "old-bot")).subject, "before");
  await assert.rejects(db.query("update app_bots set owner=null where bot='old-bot'"), /app_bots_one_principal/);
});

test("teams retain personal accounts; membership returns roles and no invite tokens", async () => {
  const f = await fixture();
  await f.invite(f.users.bob, "admin");
  await f.invite(f.users.cara);
  assert.equal(f.team.billingSubject, `team:${f.team.id}`);
  assert.equal((await f.teams.list(f.users.alice))[0].role, "owner");
  assert.equal((await f.teams.list(f.users.bob))[0].role, "admin");
  assert.deepEqual(await f.teams.list(f.users.dan), []);
  assert.equal((await f.teams.get(f.users.cara, f.team.id)).members.length, 3);
  assert.deepEqual((await f.teams.get(f.users.cara, f.team.id)).invites, []);
  assert.equal((await f.db.query("select count(*)::int n from users")).rows[0].n, 4);
  await assert.rejects(f.teams.update(f.users.cara, f.team.id, "Oops"), forbidden);
  await f.teams.update(f.users.bob, f.team.id, "Renamed");
  assert.equal((await f.teams.get(f.users.alice, f.team.id)).team.name, "Renamed");
});

test("invitations are hashed, targeted, revocable, expiring and accepted once under concurrency", async () => {
  const f = await fixture();
  const invite = await f.teams.invite(f.users.alice, f.team.id, { userId: f.users.bob, role: "member" });
  const stored = (await f.db.query("select * from team_invites where id=$1", [invite.id])).rows[0];
  assert.ok(!JSON.stringify(stored).includes(invite.token));
  assert.equal(stored.token_hash.length, 64);
  assert.equal((await f.teams.invitation(invite.token)).teamName, "Our bots");
  await assert.rejects(f.teams.accept(f.users.cara, invite.token), forbidden);
  const accepted = await Promise.allSettled([f.teams.accept(f.users.bob, invite.token), f.teams.accept(f.users.bob, invite.token)]);
  assert.equal(accepted.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await f.teams.list(f.users.bob)).length, 1);
  await assert.rejects(f.teams.invitation(invite.token), missing);
  const expired = await f.teams.invite(f.users.alice, f.team.id, { role: "member" });
  await f.db.query("update team_invites set expires_at=now()-interval '1 second' where id=$1", [expired.id]);
  await assert.rejects(f.teams.accept(f.users.cara, expired.token), missing);
  const revoked = await f.teams.invite(f.users.alice, f.team.id, { role: "member" });
  await f.teams.revokeInvite(f.users.alice, f.team.id, revoked.id);
  await assert.rejects(f.teams.accept(f.users.cara, revoked.token), missing);
});

test("accepting another invitation preserves an existing role", async () => {
  const f = await fixture();
  const ownerInvite = await f.teams.invite(f.users.alice, f.team.id, { role: "member" });
  assert.equal((await f.teams.accept(f.users.alice, ownerInvite.token)).role, "owner");
  await f.invite(f.users.bob);
  const upgrade = await f.teams.invite(f.users.alice, f.team.id, { role: "admin" });
  assert.equal((await f.teams.accept(f.users.bob, upgrade.token)).role, "member");
});

test("member, admin and owner bot permissions are enforced in code", async () => {
  const f = await fixture();
  await f.invite(f.users.bob, "admin"); await f.invite(f.users.cara);
  const bot = await f.bot();
  await f.teams.moveBot(f.users.alice, bot, f.team.id);
  const allowed: Record<string, BotAction[]> = {
    alice: ["read", "edit", "spend", "deploy", "settings", "invite", "delete", "move"],
    bob: ["read", "edit", "spend", "deploy", "settings", "invite"],
    cara: ["read", "edit", "spend"],
  };
  for (const who of ["alice", "bob", "cara"] as const) {
    for (const action of ["read", "edit", "spend", "deploy", "settings", "invite", "delete", "move"] as BotAction[]) {
      if (allowed[who].includes(action)) assert.equal((await requireBotAccess(f.db, f.users[who], bot, action)).subject, f.team.billingSubject);
      else await assert.rejects(requireBotAccess(f.db, f.users[who], bot, action), forbidden);
    }
  }
  await assert.rejects(requireBotAccess(f.db, f.users.dan, bot, "read"), missing);
});

test("per-bot visibility filters both direct access and listing, and revocation takes effect immediately", async () => {
  const f = await fixture();
  await f.invite(f.users.bob, "admin"); await f.invite(f.users.cara); await f.invite(f.users.dan);
  const bot = await f.bot(); await f.teams.moveBot(f.users.alice, bot, f.team.id);
  await f.teams.setVisibility(f.users.alice, bot, "restricted", [f.users.cara]);
  assert.equal((await f.teams.get(f.users.cara, f.team.id)).bots.length, 1);
  assert.equal((await f.teams.get(f.users.dan, f.team.id)).bots.length, 0);
  assert.equal((await f.teams.get(f.users.bob, f.team.id)).bots.length, 1);
  await assert.rejects(f.teams.requireBot(f.users.dan, bot), missing);
  assert.equal((await f.db.query(`select bot from app_bots a where ${botVisibleSql("a", "$1")}`, [f.users.dan])).rowCount, 0);
  await f.teams.removeMember(f.users.alice, f.team.id, f.users.cara);
  await assert.rejects(f.teams.requireBot(f.users.cara, bot), missing);
  assert.deepEqual((await f.teams.visibility(f.users.alice, bot)).memberIds, []);
  await assert.rejects(f.teams.setVisibility(f.users.cara, bot, "team", []), missing);
});

test("moving a bot replaces the principal, retains source identity and revokes the former owner's access", async () => {
  const f = await fixture(); await f.invite(f.users.bob, "admin");
  const bot = await f.bot();
  const before = await f.teams.moveBot(f.users.alice, bot, f.team.id);
  assert.equal(before.owner, null); assert.equal(before.subject, f.team.billingSubject);
  assert.equal(f.moves[0].from.subject, f.users.alice);
  assert.equal(f.moves[0].to.subject, f.team.billingSubject);
  await assert.rejects(f.teams.moveBot(f.users.bob, bot, null), forbidden);
  await f.teams.setRole(f.users.alice, f.team.id, f.users.bob, "owner");
  const moved = await f.teams.moveBot(f.users.bob, bot, null);
  assert.equal(moved.owner, f.users.bob); assert.equal(moved.teamId, null);
  await assert.rejects(f.teams.requireBot(f.users.alice, bot), missing);
  const row = (await f.db.query("select created_by from app_bots where bot=$1", [bot])).rows[0];
  assert.equal(row.created_by, f.users.alice);
  assert.equal((await f.teams.audit(f.users.bob, bot)).filter(a => a.action === "bot.moved").length, 2);
});

test("a failed writer transition rolls back ownership and does not report a successful move", async () => {
  const f = await fixture(), bot = await f.bot();
  const teams = new Teams(f.db, { beforeMove: async () => { throw new Error("writer is busy"); } });
  await assert.rejects(teams.moveBot(f.users.alice, bot, f.team.id), /writer is busy/);
  assert.equal((await botPrincipal(f.db, bot)).subject, f.users.alice);
  assert.deepEqual(await teams.audit(f.users.alice, bot), []);
});

test("concurrent owner departures cannot strand a team; admins cannot promote themselves", async () => {
  const f = await fixture(); await f.invite(f.users.bob, "admin");
  await assert.rejects(f.teams.setRole(f.users.bob, f.team.id, f.users.bob, "owner"), forbidden);
  await f.teams.setRole(f.users.alice, f.team.id, f.users.bob, "owner");
  const results = await Promise.allSettled([
    f.teams.removeMember(f.users.alice, f.team.id, f.users.alice),
    f.teams.removeMember(f.users.bob, f.team.id, f.users.bob),
  ]);
  assert.equal(results.filter(r => r.status === "fulfilled").length, 1);
  assert.equal((await f.db.query("select count(*)::int n from team_members where team_id=$1 and role='owner'", [f.team.id])).rows[0].n, 1);
  await assert.rejects(f.db.query("delete from team_members where team_id=$1", [f.team.id]), /needs at least one owner/);
});

test("the database checks both teams when an owner membership is moved directly", async () => {
  const f = await fixture();
  const destination = await f.teams.create(f.users.bob, "Destination");
  const move = () => f.db.query("update team_members set team_id=$2 where team_id=$1 and user_id=$3", [f.team.id, destination.id, f.users.alice]);
  await assert.rejects(move(), /needs at least one owner/);
  assert.equal((await f.teams.requireTeam(f.users.alice, f.team.id)).role, "owner");
  await f.invite(f.users.bob, "admin");
  await f.teams.setRole(f.users.alice, f.team.id, f.users.bob, "owner");
  await move();
  assert.equal((await f.teams.requireTeam(f.users.bob, f.team.id)).role, "owner");
  assert.equal((await f.teams.requireTeam(f.users.alice, destination.id)).role, "owner");
});

test("policy changes can drain an in-flight worker while its audit insert references the team", async () => {
  const f = await fixture(); await f.invite(f.users.bob);
  let audited = false;
  const teams = new Teams(f.db, { beforePolicyChange: async () => {
    const writer = await f.db.connect();
    try {
      await writer.query("set lock_timeout='500ms'");
      await writer.query("insert into team_audit(id,team_id,actor,action) values($1,$2,$3,'worker.finished')", [randomUUID(), f.team.id, f.users.bob]);
      audited = true;
    } finally { await writer.query("reset lock_timeout"); writer.release(); }
  } });
  await teams.removeMember(f.users.alice, f.team.id, f.users.bob);
  assert.equal(audited, true);
});

test("team routes derive the actor from the session, reject spoofed fields, and do not share private builder chats", async () => {
  const f = await fixture();
  type Context = { session: Session | null };
  const routes: Route<Context>[] = [];
  const walletCalls: string[] = [];
  registerTeamRoutes((method, path, handler) => routes.push({ method, path, handler }), c => {
    if (!c.session) throw new ApiError(401, "unauthenticated", "Sign in first"); return c.session;
  }, f.teams, {
    get: async actor => { walletCalls.push(actor); return { balance: 0, held: 0, lots: [], history: [] }; },
    transfer: async actor => { walletCalls.push(actor); return { balance: 10, held: 0, lots: [], history: [] }; },
  });
  const dispatch = async (method: string, path: string, actor: string | null, payload?: unknown) => {
    const found = matcher(routes)(method, path);
    assert.ok(found && "route" in found);
    return found.route.handler(new Request(`https://bots.test${path}`, { method, ...(payload === undefined ? {} : { body: JSON.stringify(payload) }) }), found.params,
      { session: actor ? { id: "session", user: { id: actor, name: "Person", avatarUrl: null } } : null });
  };
  await assert.rejects(dispatch("GET", "/api/teams", null), (e: unknown) => e instanceof ApiError && e.status === 401);
  await assert.rejects(dispatch("POST", "/api/teams", f.users.alice, { name: "Spoof", actor: f.users.bob }), /Unrecognized key/);
  await assert.rejects(dispatch("POST", `/api/teams/${f.team.id}/credits/transfers`, f.users.alice, { credits: 1, requestId: "same", user: f.users.bob }), /Unrecognized key/);
  const response = await dispatch("POST", `/api/teams/${f.team.id}/credits/transfers`, f.users.alice, { credits: 10, requestId: "same" });
  assert.equal((await response.json()).balance, 10); assert.deepEqual(walletCalls, [f.users.alice]);
  assert.equal(TeamTransfer.safeParse({ credits: 0, requestId: "x" }).success, false);
  assert.equal(TeamTransfer.safeParse({ credits: 0.1, requestId: "x" }).success, false);
  const detail = await dispatch("GET", `/api/teams/${f.team.id}`, f.users.alice);
  assert.deepEqual(Object.keys(await detail.json()).sort(), ["bots", "invites", "members", "team"]);
});
