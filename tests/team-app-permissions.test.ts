import { test } from "node:test";
import assert from "node:assert/strict";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { ApiError } from "../src/api/http.ts";
import { Teams } from "../src/app/teams.ts";
import { withDiscordAppLock } from "../src/app/discord-app-lock.ts";
import type { AppRecord } from "../src/discord/index.ts";
import { testDatabase } from "./storage-helpers.ts";

const denied = (status: number) => (error: unknown) => error instanceof ApiError && error.status === status;

async function fixture(onDelete?: () => Promise<void>) {
  const { pool } = await testDatabase(), db = pool();
  const alice = "720000000000000001", bob = "720000000000000002", app = "820000000000000001", bot = "team-app";
  await db.query("insert into users(id,name) values($1,'Alice'),($2,'Bob')", [alice, bob]);
  await db.query("insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status) values($1,$2,$1,'App','key','sealed','ready')", [app, alice]);
  await db.query("insert into discord_bots(bot,name,app) values($1,'app-bot',$2)", [bot, app]);
  await db.query("insert into app_bots(bot,owner) values($1,$2)", [bot, alice]);
  const teams = new Teams(db), team = await teams.create(alice, "App team");
  const invitation = await teams.invite(alice, team.id, { userId: bob, role: "admin" });
  await teams.accept(bob, invitation.token);
  await teams.setRole(alice, team.id, bob, "owner");
  await teams.moveBot(alice, bot, team.id);
  const calls: string[] = [];
  const record = { applicationId: app, owner: alice, bot } as AppRecord;
  const apps = {
    inspect: async () => ({ applicationId: app }),
    connect: async () => { calls.push("connect"); return record; },
    owned: async () => record,
    get: async () => record,
    updateProfile: async (owner: string) => { assert.equal(owner, alice, "the stored app credential owner stays internal"); calls.push("profile"); return record; },
    refresh: async () => { calls.push("refresh"); return record; },
    remove: async () => { calls.push("remove"); return { madeWith: {} }; },
  };
  const bots = new Bots({ db, admin: { apps, directory: { bot: async () => null } }, rest: {}, onDelete } as unknown as BotsDeps);
  return { db, alice, bob, app, bot, team, teams, bots, calls };
}

test("a personally owned Discord app cannot bypass its team bot's settings and delete roles", async () => {
  const f = await fixture();
  await f.teams.setRole(f.bob, f.team.id, f.alice, "member");
  for (const operation of [
    () => f.bots.updateApp(f.alice, f.app, { description: "changed" }),
    () => f.bots.replaceAppToken(f.alice, f.app, "token"),
    () => f.bots.connectApp(f.alice, "token"),
    () => f.bots.refreshApp(f.alice, f.app),
    () => f.bots.removeApp(f.alice, f.app),
    () => f.bots.withAppAccess(f.alice, f.app, "settings", async () => { f.calls.push("intent"); }),
  ]) await assert.rejects(operation(), denied(403));
  assert.deepEqual(f.calls, []);

  await f.teams.setRole(f.bob, f.team.id, f.alice, "admin");
  await f.bots.updateApp(f.alice, f.app, { description: "allowed" });
  assert.deepEqual(f.calls, ["profile"]);
  await assert.rejects(f.bots.removeApp(f.alice, f.app), denied(403));
  await f.teams.setRole(f.bob, f.team.id, f.alice, "owner");
  await f.bots.withAppAccess(f.alice, f.app, "delete", async () => { f.calls.push("delete-authorized"); });
  assert.deepEqual(f.calls, ["profile", "delete-authorized"]);
});

test("deletion preserves the bot and its source when stopping its owner fails", async () => {
  const f = await fixture(async () => { throw new Error("owner did not stop"); });
  await assert.rejects(f.bots.remove(f.alice, f.bot, "page"), /owner did not stop/);
  assert.equal((await f.db.query("select bot from app_bots where bot=$1", [f.bot])).rowCount, 1);
  assert.equal((await f.db.query("select bot from discord_bots where bot=$1", [f.bot])).rowCount, 1);
  assert.equal((await f.db.query("select bot from deleted_bots where bot=$1", [f.bot])).rowCount, 0);
});

test("removing the original app owner revokes every attached-bot mutation; unattached apps stay personal", async () => {
  const f = await fixture();
  await f.teams.removeMember(f.bob, f.team.id, f.alice);
  for (const operation of [
    () => f.bots.updateApp(f.alice, f.app, { name: "changed" }),
    () => f.bots.replaceAppToken(f.alice, f.app, "token"),
    () => f.bots.connectApp(f.alice, "token"),
    () => f.bots.refreshApp(f.alice, f.app),
    () => f.bots.removeApp(f.alice, f.app),
    () => f.bots.withAppAccess(f.alice, f.app, "settings", async () => { f.calls.push("secret"); }),
  ]) await assert.rejects(operation(), denied(404));
  assert.deepEqual(f.calls, []);
  await f.bots.updateApp(f.bob, f.app, { description: "The remaining team owner maintains the app" });
  assert.deepEqual(f.calls, ["profile"]);
  await f.bots.withAppAccess(f.bob, f.app, "delete", async owner => { assert.equal(owner, f.alice); });
  await assert.rejects(f.bots.withAppAccess(f.alice, f.app, "read", async () => "private app"), denied(404));
  assert.equal(await f.bots.withAppAccess(f.alice, "unattached-app", "settings", async () => "personal"), "personal");
  assert.equal((await f.db.query("select app from discord_bots where bot=$1", [f.bot])).rows[0].app, f.app);
});

test("a personal app request cannot cross a concurrent attachment and team revocation", async () => {
  const f = await fixture();
  await f.db.query("update discord_bots set app=null where bot=$1", [f.bot]);
  let entered!: () => void, finish!: () => void;
  const inside = new Promise<void>(resolve => { entered = resolve; });
  const release = new Promise<void>(resolve => { finish = resolve; });
  const attachment = withDiscordAppLock(f.db, f.app, async () => { entered(); await release; });
  await inside;

  // Stop the competing request just after its read of the unattached app. The attachment owns the app lock;
  // the request must recheck that read after admission, before calling the credential mutation.
  let read!: () => void;
  const observed = new Promise<void>(resolve => { read = resolve; });
  const originalQuery = f.db.query;
  f.db.query = ((...args: unknown[]) => {
    const result = Reflect.apply(originalQuery, f.db, args);
    return typeof args[0] === "string" && args[0].startsWith("select b.bot,a.owner")
      ? result.then((value: unknown) => { read(); return value; }) : result;
  }) as typeof f.db.query;
  const changed = f.bots.withAppAccess(f.alice, f.app, "settings", async () => { f.calls.push("credential mutation"); });
  await observed;
  f.db.query = originalQuery;
  await f.db.query("update discord_bots set app=$2 where bot=$1", [f.bot, f.app]);
  await f.teams.removeMember(f.bob, f.team.id, f.alice);
  finish();
  await attachment;
  await assert.rejects(changed, denied(409));
  assert.deepEqual(f.calls, []);
});
