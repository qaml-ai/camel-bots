import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import pg from "pg";
import { botHistory, changesVia } from "../src/api/bot-changes.ts";
import { createApi, type ApiConfig } from "../src/api/api.ts";
import { OwnerNotices, type OwnerNoticesOptions } from "../src/ops/owner-notices.ts";
import { DiscordApps } from "../src/discord/apps.ts";
import { DiscordApiError, DiscordRest, RateLimitedError } from "../src/discord/rest.ts";
import { hasTransferSchema, pruneTransferLimits } from "../src/app/transfer-schema.ts";
import { transaction, type Db } from "../src/db.ts";
import { BotTransfers } from "../src/api/bot-transfers.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { communityCard } from "../src/api/community-card.ts";
import { installServers } from "../src/api/mcp.ts";
import { Sharing } from "../src/api/sharing.ts";
import { BotAgents, SMOKE_KEY } from "../src/app/agents.ts";
import { Bans } from "../src/app/bans.ts";
import { BotSecrets } from "../src/app/bot-secrets.ts";
import { MADE_WITH_PLAN_BOTS, MADE_WITH_OFF_CREDITS, microOfCredits } from "../src/app/credit-skus.ts";
import { botCreditNow, noteCreditRefusal } from "../src/app/credits.ts";
import { LOCAL_CREDIT_TENANT } from "../src/app/local-end-user-credits.ts";
import { MadeWithOff } from "../src/app/made-with-off.ts";
import { TierGates, TierLimitError } from "../src/app/tier-gates.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";
import { Versions } from "../src/app/versions.ts";
import { referralsReport } from "../src/ops/referrals-report.ts";
import { rewardsReport } from "../src/ops/rewards-report.ts";
import { creditsOfCostUsd } from "../src/shared/paywall.ts";
import { testDatabase } from "./storage-helpers.ts";

const db = (await testDatabase()).pool();

async function world() {
  await db.query(`truncate users, app_bots, discord_bots, bot_changes, voice_calls, feeds, twitch_follows, bans, template_updates,
    app_incidents, permission_notices, bot_credit_out, bot_ai_spend, end_user_ledger, bot_versions, discord_apps, bot_agents, bot_agent_definitions cascade`);
  await db.query(`insert into users(id, name, username) values ('a','Ada','ada'), ('b','Bo','bo'), ('c','Cy','cy'), ('d','Dee','dee');
    insert into app_bots(bot, owner) values ('bot','a'), ('other','b');
    insert into discord_bots(bot, name) values ('bot','tea'), ('other','coffee');
    insert into bot_shares(bot) values ('bot');
    insert into bot_collaborators(bot, person) values ('bot','b'), ('bot','c')`);
  const sharing = new Sharing({ db, publicUrl: "https://bots.example" });
  return { db, sharing, transfers: sharing.transfers, bots: new Bots({ db, admin: {} } as BotsDeps) };
}

test("only the owner offers it to a current editor; only the two parties see the offer or can act on it", async () => {
  const { transfers, sharing, bots } = await world();
  const send = (who: string, to: string, name = to === "b" ? "bo" : "cy") => transfers.send(who, "bot", to, name);
  await assert.rejects(send("b", "c"), { code: "owner_only", status: 403 });
  await assert.rejects(send("d", "b"), { code: "not_found", status: 404 });
  await assert.rejects(send("a", "d"), { code: "not_editor", status: 409 });
  await assert.rejects(send("a", "b", "coffee"), { code: "confirm_mismatch", status: 400 });
  const transfer = await send("a", "b", " @Bo ");
  assert.deepEqual(transfer, { id: transfer.id, direction: "outgoing",
    from: { id: "a", name: "Ada", username: "ada", avatarUrl: null }, to: { id: "b", name: "Bo", username: "bo", avatarUrl: null },
    createdAt: transfer.createdAt, expiresAt: transfer.expiresAt, problems: [], facts: { credits7d: 0, secrets: 0, senderSecrets: 0, appName: null, madeWithHidden: false } });
  assert.equal(Date.parse(transfer.expiresAt) - Date.parse(transfer.createdAt), 7 * 86400_000);
  assert.deepEqual((await sharing.view("a", "bot")).transfer, transfer);
  assert.deepEqual((await sharing.view("b", "bot")).transfer, { ...transfer, direction: "incoming", facts: { credits7d: 0, secrets: 0, senderSecrets: 0, appName: null, madeWithReturns: false } });
  assert.equal((await sharing.view("c", "bot")).transfer, null);
  for (const [who, direction, person] of [["a", "outgoing", { id: "b", name: "Bo" }], ["b", "incoming", { id: "a", name: "Ada" }]] as const) {
    assert.deepEqual((await bots.get(who, "bot")).sharing?.transfer, { direction, person, expiresAt: transfer.expiresAt });
  }
  assert.equal((await bots.get("c", "bot")).sharing?.transfer, null);
  await assert.rejects(send("a", "c"), { code: "transfer_exists" });
  await assert.rejects(transfers.respond("c", "bot", transfer.id, true), { code: "transfer_ended" });
  await assert.rejects(transfers.cancel("b", "bot"), { code: "owner_only" });
  await transfers.cancel("a", "bot");
  await assert.rejects(transfers.cancel("a", "bot"), { status: 404 });
  const next = await send("a", "b");
  await assert.rejects(transfers.respond("b", "bot", transfer.id, false), { code: "transfer_ended" });
  await transfers.respond("b", "bot", next.id, false);
  assert.equal(await transfers.view("a", "bot"), null);
});

test("the owner previews problems and the Made with line for each editor before sending", async () => {
  const { db } = await world();
  const apps = { onTransferTeam: async () => { throw new Error("unexpected Discord call on Camel's app"); } };
  const sharing = new Sharing({ db, apps, publicUrl: "https://bots.example" });
  await db.query(`update discord_bots set name='Tea' where bot='other';
    insert into bot_webhooks(bot,name,token,source) select 'other','hook'||i,'unused','dynamic' from generate_series(1,100) i;
    insert into bot_webhooks(bot,name,token,source) values ('bot','extra','unused','dynamic');
    insert into made_with_off(bot,off,paid_through) values ('bot',true,now() + interval '1 day');
    insert into made_with_owners(owner,plan) values ('c',true)`);
  const preview = async () => {
    const view = await sharing.view("a", "bot");
    for (const editor of view.collaborators) assert.ok(!("transferMadeWithReturns" in editor) && !("madeWithHidden" in editor));
    return [view.madeWithHidden, ...view.collaborators.map(({ id, transferProblems }) => [id, transferProblems])];
  };
  assert.deepEqual(await preview(), [true, ["b", [{ code: "name_taken" }]], ["c", []]]);
  for (const editor of (await sharing.view("b", "bot")).collaborators) {
    assert.equal("transferProblems" in editor || "transferMadeWithReturns" in editor, false);
  }
  await db.query("update made_with_off set renewing_from=now() where bot='bot'");
  assert.deepEqual(await preview(), [true, ["b", [{ code: "name_taken" }]], ["c", []]]);
  await db.query(`update discord_bots set name='coffee' where bot='other';
    delete from bot_webhooks where bot='other' and name='hook1';
    update made_with_off set off=false, renewing_from=null where bot='bot'`);
  assert.deepEqual(await preview(), [false, ["b", []], ["c", []]]);
  // A ban can be visible before the account's editor rows are removed or its bots are paused.
  await db.query("update users set banned_at = now() where id = 'b'");
  assert.deepEqual(await preview(), [false, ["b", undefined], ["c", []]]);
  await db.query("update users set banned_at = now() where id = 'a'");
  assert.deepEqual(await preview(), [false, ["b", undefined], ["c", undefined]]);
});

test("sharing shows only the latest transfer, to its parties, for seven days after it ends", async () => {
  const { db, transfers, sharing } = await world();
  const last = async (person: string) => (await sharing.view(person, "bot")).lastTransfer;
  assert.equal(await last("a"), null);
  await assert.rejects(sharing.view("d", "bot"), { status: 404 });
  const first = await transfers.send("a", "bot", "b", "bo");
  await transfers.cancel("a", "bot");
  const endedAt = async (id: string) => (await db.query("select ended_at from bot_transfers where id=$1", [id])).rows[0].ended_at.toISOString();
  const cancelled = { outcome: "cancelled", from: first.from, to: first.to, endedAt: await endedAt(first.id) };
  assert.deepEqual(await Promise.all(["a", "b", "c"].map(last)), [cancelled, cancelled, null]);

  const next = await transfers.send("a", "bot", "c", "cy");
  assert.deepEqual(await Promise.all(["a", "b", "c"].map(last)), [null, null, null]);
  await transfers.respond("c", "bot", next.id, false);
  const declined = { outcome: "declined", from: next.from, to: next.to, endedAt: await endedAt(next.id) };
  assert.deepEqual(await Promise.all(["a", "b", "c"].map(last)), [declined, null, declined]);
  await assert.rejects(sharing.view("d", "bot"), { status: 404 });

  const final = await transfers.send("a", "bot", "b", "bo");
  await transfers.respond("b", "bot", final.id, true);
  const accepted = { outcome: "accepted", from: final.from, to: final.to, endedAt: await endedAt(final.id) };
  assert.deepEqual(await Promise.all(["a", "b", "c"].map(last)), [accepted, accepted, null]);
  await db.query("update bot_transfers set ended_at = ended_at - interval '7 days' + interval '1 minute'");
  assert.deepEqual(await last("b"), { ...accepted, endedAt: await endedAt(final.id) });
  await db.query("update bot_transfers set ended_at = ended_at - interval '2 minutes'");
  assert.deepEqual(await Promise.all(["a", "b", "c"].map(last)), [null, null, null]);
});

test("accept commits the owner, editors, billing and pending notices together before running hooks", async () => {
  const { db, sharing } = await world();
  const oldInvite = await sharing.invite("a", "bot", { username: "dee" });
  await db.query(`insert into bot_credit_out(bot,subject,day) values ('bot','a',current_date);
    insert into reward_touches(person,owner,bot,at) values ('member','a','bot',now());
    insert into bot_lifetimes(bot,owner,created_at) values ('bot','a',now());
    insert into made_with_off(bot,off,plan_at,paid_through) values ('bot',true,now(),'2030-01-01Z');
    insert into template_updates(bot,owner,mode,status,from_templates,to_templates,reason,notified_at)
      values ('bot','a','request','applied',1,2,'test',null), ('bot','a','request','applied',2,3,'test',now())`);
  const callStarted = Date.now() - 2000;
  const ownersAfterCommit: string[] = [];
  const transfers = new BotTransfers({ db, afterAccept: async bot => {
    ownersAfterCommit.push((await db.query("select owner from app_bots where bot = $1", [bot])).rows[0].owner);
    if (ownersAfterCommit.length === 1) throw new Error("simulated hook failure");
  } });
  const { id, facts } = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual(facts, { credits7d: 0, secrets: 0, senderSecrets: 0, appName: null, madeWithHidden: true });
  await transfers.respond("b", "bot", id, true);
  assert.deepEqual(ownersAfterCommit, ["b"]);
  await transfers.respond("b", "bot", id, true);
  assert.deepEqual(ownersAfterCommit, ["b", "b"]);
  const view = await sharing.view("a", "bot");
  assert.deepEqual([view.role, view.shared, view.transfer, view.owner.id, view.collaborators.map(c => c.id).sort()],
    ["collaborator", true, null, "b", ["a", "c"]]);
  assert.deepEqual((await sharing.view("b", "bot")).invites, []);
  assert.deepEqual((await db.query("select person from reward_touches where bot = 'bot'")).rows, [{ person: "member" }]);
  assert.equal((await botCreditNow(db, "bot")).credit.subject, "b");
  await noteCreditRefusal(db, "bot", callStarted,
    { code: "end_user_credit", reason: "daily_limit", message: "The previous call reached its daily credit limit." });
  assert.equal((await db.query("select count(*)::int n from bot_credit_out")).rows[0].n, 0);
  assert.deepEqual((await db.query("select owner from bot_lifetimes")).rows, [{ owner: "b" }]);
  assert.deepEqual((await db.query("select owner from template_updates order by id")).rows, [{ owner: "b" }, { owner: "a" }]);
  const off = (await db.query("select * from made_with_off")).rows[0];
  assert.deepEqual([off.off, off.plan_at, off.paid_through, off.renew_from_credits], [true, null, new Date("2030-01-01Z"), false]);
  assert.deepEqual((await db.query("select kind, person, detail from bot_changes order by id desc limit 2")).rows, [
    { kind: "owner_changed", person: "b", detail: { from: "a", to: "b", editor: "a" } },
    { kind: "invite_cancelled", person: "a", detail: { invite: oldInvite.invite.id, transfer: id } },
  ]);
});

test("a failed audit write rolls back the swap, invite revocation and billing changes together", async () => {
  const { db, transfers, sharing } = await world();
  const { invite } = await sharing.invite("a", "bot", { username: "dee" });
  const offer = await transfers.send("a", "bot", "b", "bo");
  await db.query(`insert into bot_credit_out(bot,subject,day) values ('bot','a',current_date);
    alter table bot_changes add constraint fail_owner_change check (kind <> 'owner_changed') not valid`);
  try {
    await assert.rejects(transfers.respond("b", "bot", offer.id, true), { code: "23514" });
  } finally {
    await db.query("alter table bot_changes drop constraint fail_owner_change");
  }
  const view = await sharing.view("a", "bot");
  assert.deepEqual([view.owner.id, view.transfer?.id, view.invites[0]?.id], ["a", offer.id, invite.id]);
  assert.deepEqual(view.collaborators.map(editor => editor.id).sort(), ["b", "c"]);
  assert.deepEqual((await db.query("select subject from bot_credit_out")).rows, [{ subject: "a" }]);
  await transfers.respond("b", "bot", offer.id, true);
  assert.equal((await sharing.view("b", "bot")).role, "owner");
});

test("voice calls and pending charges block accept until they clear", async () => {
  const { db, transfers } = await world();
  await db.query(`insert into voice_calls(app,guild,bot,channel,state) values ('app','guild','bot','voice','live');
    insert into made_with_off(bot,renewing_from) values ('bot',now())`);
  const { id, problems } = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual((await transfers.check("a", "bot", "b")).problems, [{ code: "voice_live" }, { code: "made_with_renewing" }]);
  assert.deepEqual(problems, [{ code: "voice_live" }, { code: "made_with_renewing" }]);
  const accept = () => transfers.respond("b", "bot", id, true);
  await assert.rejects(accept(), { code: "voice_live" });
  await db.query("update voice_calls set state='joining', node='voice-node', updated_at=now()");
  await assert.rejects(accept(), { code: "voice_live" }); // Fresh join, no node lease yet.
  await db.query(`update voice_calls set updated_at=now() - interval '2 minutes';
    insert into nodes(node,session,expires_at) values ('voice-node','session',now() + interval '1 minute')`);
  await assert.rejects(accept(), { code: "voice_live" }); // Slow join, live node.
  await db.query("update nodes set expires_at=now() - interval '1 second' where node='voice-node'");
  await assert.rejects(accept(), { code: "made_with_renewing" });
  await db.query("update made_with_off set renewing_from = null");
  await accept();
});

for (const others of [false, true]) test(`send lists name and cap problems, accept enforces them (${others ? "for other people" : "total"})`, async () => {
  const { db, transfers, sharing } = await world();
  const feeds = others ? 50 : 100, twitch = others ? 150 : 300;
  await db.query(`insert into feeds(url) select 'feed' || i from generate_series(1,${feeds}) i;
    insert into bot_feeds(bot,url,source,others) select 'other',url,'dynamic',${others} from feeds;
    insert into bot_feeds(bot,url,source,others) values ('bot','feed1','dynamic',true), ('bot','feed2','dynamic',false);
    insert into twitch_follows(bot,login,source,events,others) select 'other','login'||i,'dynamic','{}',${others} from generate_series(1,${twitch}) i;
    insert into twitch_follows(bot,login,source,events,others) values ('bot','login1','dynamic','{}',true), ('bot','login2','dynamic','{}',false);
    insert into bot_webhooks(bot,name,token,source) select 'other','hook'||i,'unused','dynamic' from generate_series(1,100) i;
    insert into bot_webhooks(bot,name,token,source) values ('bot','hook1','unused','dynamic');
    update discord_bots set name='tea' where bot='other'`);
  const adds = others ? 1 : 2;
  const feedCap = { count: feeds + adds, limit: feeds, adds, scope: others ? "others" : "all" };
  const twitchCap = { count: twitch + adds, limit: twitch, adds, scope: others ? "others" : "all" };
  const webhookCap = { count: 101, limit: 100, adds: 1 };
  const incoming = [{ code: "name_taken" }, { code: "over_feeds", ...feedCap }, { code: "over_twitch", ...twitchCap }, { code: "over_webhooks", ...webhookCap }];
  const codes = incoming.map(({ code }) => ({ code }));
  const offer = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual(offer.problems, codes);
  const outgoing = await sharing.view("a", "bot");
  assert.deepEqual(outgoing.transfer?.problems, codes);
  assert.deepEqual(outgoing.collaborators.find(c => c.id === "b")?.transferProblems, [{ code: "name_taken" }]);
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [{ code: "name_taken" }] });
  assert.deepEqual((await transfers.view("b", "bot"))?.problems, incoming);
  const accept = () => transfers.respond("b", "bot", offer.id, true);
  const origin = "https://bots.example";
  const api = createApi({ bots: new Bots({ db, admin: {} } as BotsDeps), builder: { sharing }, auth: { session: async () => ({ user: { id: "b" } }) },
    publicUrl: origin, discord: { clientId: "app", clientSecret: "test" } } as unknown as ApiConfig);
  for (const [error, fix] of [
    [{ code: "name_taken" }, "update discord_bots set name='coffee' where bot='other'"],
    [{ code: "over_feeds", details: feedCap }, "delete from bot_feeds where bot='other' and url in ('feed1','feed2')"],
    [{ code: "over_twitch", details: twitchCap }, "delete from twitch_follows where bot='other' and login in ('login1','login2')"],
    [{ code: "over_webhooks", details: webhookCap }, "delete from bot_webhooks where bot='other' and name='hook1'"],
  ] as const) {
    const response = (await api(new Request(origin + "/api/bots/bot/transfer/accept", { method: "POST",
      headers: { origin, "x-requested-with": "fetch", "content-type": "application/json" }, body: JSON.stringify({ id: offer.id }) })))!;
    assert.equal(response.status, 409);
    const { message, ...body } = (await response.json()).error;
    assert.ok(message.length > 0);
    assert.deepEqual(body, { code: error.code, ...("details" in error && error.details) });
    await db.query(fix);
  }
  assert.deepEqual((await transfers.view("b", "bot"))?.problems, []);
  await accept();
});

test("send reports the app team verdict and accept rechecks grants before moving the app, incident and plan place", async t => {
  const { db } = await world();
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status)
      values ('app','a','user','test','','unused','ready');
    update discord_bots set app='app' where bot='bot';
    insert into bot_versions(bot,version,script,manifest) values ('bot',1,'','{}');
    insert into bot_releases(bot,version) values ('bot',1);
    insert into app_incidents(app,owner,bot,reason,since,resolved_at) values ('app','a','bot','offline',now(),now()), ('app','a','bot','offline',now(),null);
    insert into made_with_owners(owner,plan) values ('b',true);
    insert into made_with_off(bot,off,paid_through) values ('bot',true,now() + interval '1 day');
    insert into bot_secrets(bot,name,sealed) values ('bot','one','unused'), ('bot','two','unused'), ('other','three','unused');
    update bot_secrets set set_by = 'c' where bot = 'bot' and name = 'two'`);
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  let onTeam: boolean | undefined;
  const checked: string[] = [];
  const sharing = new Sharing({ db, publicUrl: "https://bots.example", apps: { onTransferTeam: async (_sql, app, owner, person) => {
    checked.push(person);
    if (onTeam === undefined) throw new Error("Discord timeout");
    return onTeam && app === "app" && owner === "a" && person === "b";
  } } });
  const { transfers } = sharing;
  const origin = "https://bots.example";
  let viewer = "a";
  const api = createApi({ bots: new Bots({ db, admin: {} } as BotsDeps), builder: { sharing },
    auth: { session: async () => ({ user: { id: viewer } }) }, publicUrl: origin, discord: { clientId: "app", clientSecret: "test" } } as unknown as ApiConfig);
  const getSharing = async (person: string): Promise<Awaited<ReturnType<Sharing["view"]>>> => {
    viewer = person;
    const response = (await api(new Request(origin + "/api/bots/bot/sharing")))!;
    assert.equal(response.status, 200);
    return response.json();
  };
  const send = () => transfers.send("a", "bot", "b", "bo");
  const unavailable = { status: 409, code: "discord_unavailable", message: "Discord didn't answer. Try again in a minute." };
  await assert.rejects(transfers.send("a", "bot", "b", "wrong"), { code: "confirm_mismatch" });
  assert.deepEqual(checked, []);
  assert.deepEqual((await getSharing("a")).collaborators.map(c => c.transferProblems), [[], []]);
  assert.deepEqual(checked, []);
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [] });
  await assert.rejects(send(), unavailable);
  assert.deepEqual(checked.splice(0), ["b"]); // Failure is cached for a minute.
  t.mock.timers.tick(61_000);
  onTeam = false;
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [{ code: "not_on_app_team" }] });
  assert.deepEqual(checked.splice(0), ["b"]);
  assert.deepEqual((await getSharing("a")).collaborators.map(c => c.transferProblems), [[{ code: "not_on_app_team" }], []]);
  const { id, facts, problems } = await send();
  assert.deepEqual(problems, [{ code: "not_on_app_team" }]);
  assert.deepEqual((await transfers.view("b", "bot"))?.problems, problems);
  assert.deepEqual(checked, []);
  await assert.rejects(transfers.respond("b", "bot", id, true), { code: "not_on_app_team" });
  assert.deepEqual(checked.splice(0), ["b"]); // Even a negative verdict is checked afresh on accept.
  t.mock.timers.tick(61_000);
  assert.deepEqual((await transfers.view("b", "bot"))?.problems, []);
  await assert.rejects(send(), { code: "transfer_exists" });
  assert.deepEqual(checked, []);
  assert.deepEqual(facts, { credits7d: 0, secrets: 2, senderSecrets: 1, appName: "test", madeWithHidden: true });
  assert.deepEqual((await getSharing("a")).transfer?.facts, facts);
  assert.deepEqual((await getSharing("b")).transfer?.facts, { credits7d: 0, secrets: 2, senderSecrets: 1, appName: "test", madeWithReturns: false });
  await db.query("insert into app_bots(bot,owner) select 'place' || i,'b' from generate_series(1,$1::int) i", [MADE_WITH_PLAN_BOTS]);
  await db.query(`insert into made_with_off(bot,off,plan_at) select bot,true,now() from app_bots where bot like 'place%';
    delete from bot_secrets where bot='bot' and name='one'`);
  assert.deepEqual((await getSharing("b")).transfer?.facts, { credits7d: 0, secrets: 1, senderSecrets: 0, appName: "test", madeWithReturns: false });
  assert.equal((await getSharing("a")).madeWithHidden, true);
  assert.deepEqual(checked, []);
  await db.query("delete from app_bots where bot='place1'");
  onTeam = true;
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [] });
  assert.deepEqual(checked.splice(0), ["b"]);
  await db.query("update discord_apps set status='needs_token'");
  await assert.rejects(transfers.respond("b", "bot", id, true), unavailable);
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [] });
  assert.deepEqual(checked, []);
  await db.query("update discord_apps set status='ready'");
  onTeam = undefined;
  await assert.rejects(transfers.respond("b", "bot", id, true), unavailable);
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [] });
  assert.deepEqual(checked.splice(0), ["b"]);
  onTeam = true;
  await transfers.respond("b", "bot", id, true);
  assert.deepEqual(checked.splice(0), ["b"]); // A cached outage also cannot decide acceptance.
  assert.deepEqual((await db.query("select owner from discord_apps")).rows, [{ owner: "b" }]);
  assert.deepEqual((await db.query("select owner from app_incidents order by id")).rows, [{ owner: "a" }, { owner: "b" }]);
  assert.deepEqual((await db.query("select off, plan_at is not null as covered, paid_through > now() as paid, renew_from_credits from made_with_off where bot='bot'")).rows,
    [{ off: true, covered: true, paid: true, renew_from_credits: false }]);
});

test("expiry, editor removal and bans end an offer permanently; all sends count in the rolling day", async () => {
  const { db, sharing, transfers } = await world();
  const send = () => transfers.send("a", "bot", "b", "bo");
  const stale = async (id: string) => {
    assert.equal(await transfers.view("a", "bot"), null);
    await assert.rejects(transfers.respond("b", "bot", id, true), { code: "transfer_ended" });
  };
  const expired = await send();
  const { rows: [expiry] } = await db.query("update bot_transfers set expires_at = now() - interval '1 second' returning expires_at, ended_at, outcome");
  assert.deepEqual([expiry.ended_at, expiry.outcome], [null, null]);
  const lastExpired = { outcome: "expired", from: expired.from, to: expired.to, endedAt: expiry.expires_at.toISOString() };
  for (const person of ["a", "b"]) assert.deepEqual((await sharing.view(person, "bot")).lastTransfer, lastExpired);
  assert.equal((await sharing.view("c", "bot")).lastTransfer, null);
  await stale(expired.id);
  const left = await send();
  assert.equal((await db.query("select outcome from bot_transfers where id=$1", [expired.id])).rows[0].outcome, "expired");
  await sharing.remove("b", "bot", "b");
  assert.equal((await sharing.view("a", "bot")).lastTransfer?.outcome, "cancelled");
  await db.query("insert into bot_collaborators(bot, person) values ('bot','b')");
  await stale(left.id);
  const bans = new Bans({ db });
  const by = { by: "test", via: "ops-api" as const };
  const bannedBot = await send();
  await bans.banBot("bot", by);
  assert.equal((await sharing.view("b", "bot")).lastTransfer?.outcome, "cancelled");
  assert.ok((await sharing.view("a", "bot")).collaborators.every(c => !("transferProblems" in c) && !("transferMadeWithReturns" in c)));
  await assert.rejects(send(), { code: "banned" });
  await bans.unbanBot("bot", by);
  await stale(bannedBot.id);
  const bannedUser = await send();
  await bans.banUser("b", by);
  assert.equal((await sharing.view("a", "bot")).lastTransfer?.outcome, "cancelled");
  await assert.rejects(send(), { code: "not_editor" });
  await bans.unbanUser("b", by);
  await stale(bannedUser.id);
  await db.query("insert into bot_collaborators(bot, person) values ('bot','b') on conflict do nothing");
  const fifth = await send();
  await transfers.respond("b", "bot", fifth.id, false);
  await assert.rejects(send(), { code: "rate_limited", status: 409 });
  await db.query("update bot_transfers set created_at = now() - interval '25 hours' where id = $1", [expired.id]);
  await send();
  await db.query("delete from app_bots where bot='bot'");
  assert.deepEqual((await db.query("select id from bot_transfers")).rows, []);
});

test("racing offers have a single winner and both retries of its acceptance succeed", async () => {
  const { db, transfers } = await world();
  const offers = await Promise.allSettled(["b", "c"].map(to => transfers.send("a", "bot", to, to === "b" ? "bo" : "cy")));
  const winning = offers.find(r => r.status === "fulfilled");
  assert.ok(winning?.status === "fulfilled");
  assert.equal(offers.find(r => r.status === "rejected")?.reason.code, "transfer_exists");
  const { id, to } = winning.value;
  const accepts = await Promise.allSettled([1, 2].map(() => transfers.respond(to.id, "bot", id, true)));
  assert.equal(accepts.filter(r => r.status === "fulfilled").length, 2);
  assert.equal((await db.query("select count(*)::int n from bot_changes where kind='owner_changed'")).rows[0].n, 1);
  assert.equal((await db.query("select owner from app_bots where bot='bot'")).rows[0].owner, to.id);
});

test("two bots cannot use the recipient's last webhook slot at the same time", async () => {
  const { db, transfers } = await world();
  await db.query(`insert into app_bots(bot, owner) values ('second','c');
    insert into discord_bots(bot, name) values ('second','lemon');
    insert into bot_shares(bot) values ('second');
    insert into bot_collaborators(bot, person) values ('second','b');
    insert into bot_webhooks(bot,name,token,source) select 'other','hook'||i,'unused','dynamic' from generate_series(1,99) i;
    insert into bot_webhooks(bot,name,token,source) values ('bot','tea','unused','dynamic'), ('second','lemon','unused','dynamic')`);
  const tea = await transfers.send("a", "bot", "b", "bo");
  const lemon = await transfers.send("c", "second", "b", "bo");
  const results = await Promise.allSettled([transfers.respond("b", "bot", tea.id, true), transfers.respond("b", "second", lemon.id, true)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.find(result => result.status === "rejected")?.reason.code, "over_webhooks");
  assert.equal((await db.query("select count(*)::int as n from bot_webhooks join app_bots using (bot) where owner = 'b'")).rows[0].n, 100);
});

test("the HTTP routes require CSRF headers, return a full bot on accept, and report an ended transfer", async () => {
  const { db, sharing, bots } = await world();
  const origin = "https://bots.example";
  let person: string | null = null;
  const api = createApi({ bots, builder: { sharing }, auth: { session: async () => person ? { user: { id: person } } : null },
    publicUrl: origin, discord: { clientId: "app", clientSecret: "test" } } as unknown as ApiConfig);
  const call = async (path: string, method = "GET", body?: unknown, csrf = true) => (await api(new Request(origin + "/api/bots/bot/" + path, {
    method, headers: { ...(csrf ? { "x-requested-with": "fetch", origin } : {}), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })))!;
  const send = { to: "b", confirm: " @Bo " };
  assert.equal((await call("transfer", "POST", send)).status, 401);
  person = "a";
  const ownerView = await (await call("sharing")).json();
  assert.deepEqual(ownerView.collaborators[0].transferProblems, []);
  assert.equal(ownerView.madeWithHidden, false);
  assert.equal(ownerView.lastTransfer, null);
  assert.ok(!("transferMadeWithReturns" in ownerView.collaborators[0]));
  await db.query(`insert into bot_webhooks(bot,name,token,source) select 'other','hook'||i,'unused','dynamic' from generate_series(1,101) i`);
  assert.equal((await call("transfer", "POST", send, false)).status, 403);
  const mismatch = await call("transfer", "POST", { to: "b", confirm: "tea" });
  assert.equal(mismatch.status, 400);
  assert.deepEqual((await mismatch.json()).error, { code: "confirm_mismatch", message: "Type the editor’s Discord username to confirm." });
  const result = await call("transfer", "POST", send);
  assert.equal(result.status, 200);
  assert.deepEqual((await db.query("select via from bot_changes where bot='bot' and kind='transfer_sent'")).rows, [{ via: "web" }]);
  const { transfer } = await result.json();
  assert.deepEqual(transfer.problems, [{ code: "over_webhooks" }]);
  person = "b";
  const incoming = await (await call("sharing")).json();
  assert.deepEqual(incoming.transfer, { ...transfer, direction: "incoming", problems: [{ code: "over_webhooks", count: 101, limit: 100, adds: 0 }], facts: { credits7d: 0, secrets: 0, senderSecrets: 0, appName: null, madeWithReturns: false } });
  assert.ok(!("madeWithHidden" in incoming));
  assert.deepEqual(incoming.transfer.facts, { credits7d: 0, secrets: 0, senderSecrets: 0, appName: null, madeWithReturns: false });
  for (const editor of incoming.collaborators) {
    assert.equal("transferProblems" in editor || "transferMadeWithReturns" in editor, false);
  }
  await db.query("insert into bot_webhooks(bot,name,token,source) values ('bot','hook1','unused','dynamic')");
  person = "a";
  const outgoing = await (await call("sharing")).json();
  assert.deepEqual(outgoing.transfer.problems, [{ code: "over_webhooks" }]);
  assert.deepEqual(outgoing.transfer.facts, { credits7d: 0, secrets: 0, senderSecrets: 0, appName: null, madeWithHidden: false });
  person = "b";
  assert.deepEqual((await (await call("sharing")).json()).transfer.problems, [{ code: "over_webhooks", count: 102, limit: 100, adds: 1 }]);
  const over = await call("transfer/accept", "POST", { id: transfer.id });
  assert.equal(over.status, 409);
  assert.deepEqual((await over.json()).error, { code: "over_webhooks", message: "The editor's bots would have more than 100 webhooks. Remove some webhooks first.", count: 102, limit: 100, adds: 1 });
  await db.query("delete from bot_webhooks where bot='other'");
  const accepted = await call("transfer/accept", "POST", { id: transfer.id });
  assert.equal(accepted.status, 200);
  const { bot } = await accepted.json();
  assert.deepEqual([bot.id, bot.name, bot.sharing.owner, bot.sharing.role, bot.sharing.transfer], ["bot", "tea", "b", "owner", null]);
  assert.deepEqual(await (await call("transfer/accept", "POST", { id: transfer.id })).json(), { bot });
  const view = await (await call("sharing")).json();
  assert.deepEqual(view.lastTransfer, { outcome: "accepted", from: transfer.from, to: transfer.to, endedAt: view.lastTransfer.endedAt });
  assert.equal(new Date(view.lastTransfer.endedAt).toISOString(), view.lastTransfer.endedAt);
  assert.ok(Date.parse(view.transferAvailableAt) > Date.now() + 6 * 86400_000);
  assert.ok(view.collaborators.every((c: { transferProblems: { code: string }[] }) => c.transferProblems.length === 0));
  assert.deepEqual(await (await call("transfer/check?to=a")).json(), { problems: [{ code: "too_soon" }] });
  const soon = await call("transfer", "POST", { to: "a", confirm: "ada" });
  assert.equal(soon.status, 409);
  assert.deepEqual((await soon.json()).error, { code: "too_soon", message: "Wait seven days after a transfer before sending another." });
  assert.equal("transferAvailableAt" in (await sharing.view("a", "bot")), false);
  await db.query("update bot_transfers set ended_at = now() - interval '7 days'");
  assert.ok((await sharing.transfers.send("b", "bot", "a", "ada")).id);
  const stale = await call("transfer/decline", "POST", { id: transfer.id });
  assert.equal(stale.status, 409);
  const { error } = await stale.json();
  assert.equal(error.code, "transfer_ended");
  assert.ok(error.message.length > 0);
});

test("confirmation falls back to the bot name and spending counts debited usage in the last seven UTC days", async () => {
  const { db, transfers } = await world();
  await db.query(`update users set username=null where id='b';
    insert into bot_ai_spend(bot,day,usd) values ('bot',(now() at time zone 'UTC')::date,0.08)`);
  await db.query(`insert into end_user_ledger(tenant,end_user,bucket,kind,raw,created_at,idempotency_key,amount,balance_after)
    select tenant, payer, bucket, kind, raw, extract(epoch from ((now() at time zone 'utc')::date + days)::timestamp at time zone 'utc')::bigint * 1000,
      row_number() over ()::text, 0, 0
    from (values
      ($1, 'a', 'bot:bot', 'usage', 14000, 0), ($1, 'bot:bot', 'decide:bot', 'usage', 42000, -6),
      ($1, 'a', 'bot:bot', 'usage', 100000, -7), ($1, 'a', 'bot:bot', 'usage', 100000, 1),
      ($1, 'b', 'bot:bot', 'usage', 100000, 0), ($1, 'a', 'bot:other', 'usage', 100000, 0),
      ($1, 'a', 'bot:bot', 'adjustment', 100000, 0), ('other', 'a', 'bot:bot', 'usage', 100000, 0)
    ) entries(tenant, payer, bucket, kind, raw, days)`, [LOCAL_CREDIT_TENANT]);
  await assert.rejects(transfers.send("a", "bot", "b", "Bo"), { code: "confirm_mismatch" });
  await assert.rejects(transfers.send("a", "bot", "b", "@@Tea"), { code: "confirm_mismatch" });
  const transfer = await transfers.send("a", "bot", "b", " @tEa ");
  assert.equal(transfer.facts.credits7d, Math.round(creditsOfCostUsd(0.056)));
});

test("banning an account includes bots transferred away within 30 days", async () => {
  const { db, transfers } = await world();
  await transfers.respond("b", "bot", (await transfers.send("a", "bot", "b", "bo")).id, true);
  await db.query(`insert into bot_transfers(id,bot,from_owner,to_person,outcome,ended_at)
    values ('older','other','a','b','accepted',now() - interval '31 days')`);
  const bans = new Bans({ db });
  await bans.banUser("a", { by: "test", via: "ops-api" });
  assert.deepEqual((await db.query("select bot from app_bots where banned_at is not null")).rows, [{ bot: "bot" }]);
  const { rows: [ban] } = await db.query("select detail from bans where kind='user' and target='a'");
  assert.deepEqual(ban.detail.transferred, ["bot"]);
  assert.equal((await db.query("select banned_at from users where id='b'")).rows[0].banned_at, null);
  assert.deepEqual((await bans.unbanUser("a", { by: "test", via: "ops-api" })).bots, ["bot"]);
  assert.deepEqual((await db.query("select owner,banned_at,paused from app_bots where bot='bot'")).rows, [{ owner: "b", banned_at: null, paused: true }]);
});

test("a transfer checks the receiver's live bots and apps, and shares only problem codes with the sender", async () => {
  const { db } = await world();
  // Only the receiver's plan is read, never the sender's: b is on Free, c on Plus.
  const tierGates = new TierGates({ db, mode: "on", resolveTier: async owner => {
    assert.notEqual(owner, "a");
    return owner === "b" ? "free" : "plus";
  } });
  const { transfers } = new Sharing({ db, publicUrl: "https://bots.example", tierGates, apps: { onTransferTeam: async () => true } });
  const preview = () => transfers.check("a", "bot", "b");
  const versions = new Versions(db);
  for (const bot of ["other", "bot"]) await versions.create(bot, "", {});
  await versions.release("other", 1);
  assert.deepEqual((await preview()).problems, []);
  await versions.release("bot", 1);
  assert.deepEqual((await preview()).problems, [{ code: "plan_live_bots" }]);
  assert.deepEqual((await transfers.check("a", "bot", "c")).problems, []); // Room on Plus.
  await db.query("update app_bots set paused = true where bot = 'bot'");
  assert.deepEqual((await preview()).problems, []);
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status)
    values ('incoming','a','one','a','','unused','ready'), ('gone','b','two','b','','unused','deleted'),
           ('existing','b','three','existing','','unused','ready');
    update discord_bots set app='incoming' where bot='bot'`);
  assert.deepEqual((await preview()).problems, [{ code: "plan_apps" }]);
  await db.query("update app_bots set paused = false where bot = 'bot'");
  const codes = [{ code: "plan_live_bots" }, { code: "plan_apps" }];
  assert.deepEqual((await preview()).problems, codes);
  const offer = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual(offer.problems, codes);
  assert.deepEqual((await transfers.view("a", "bot"))?.problems, codes);
  assert.deepEqual((await transfers.view("b", "bot"))?.problems, [
    { code: "plan_live_bots", tier: "free", count: 1, limit: 1, adds: 1 },
    { code: "plan_apps", tier: "free", count: 1, limit: 1, adds: 1 },
  ]);

  const accept = () => transfers.respond("b", "bot", offer.id, true);
  takeLimitHits();
  for (const [resource, current, message] of [
    ["bot", 1, "You've reached your Free plan limit of 1 live bot. Existing bots stay online. Upgrade to camelBot Plus for up to 5, or camelBot Pro for up to 15."],
    ["byob", 1, "You've reached your Free plan limit of 1 custom Discord app. Existing apps stay online. Upgrade to camelBot Plus for up to 5, or camelBot Pro for up to 15."],
  ] as const) {
    await assert.rejects(accept, (error: unknown) => {
      assert.ok(error instanceof TierLimitError);
      assert.deepEqual([error.status, error.code, error.message], [402, "tier_limit", message]);
      assert.deepEqual([error.tierLimit.resource, error.tierLimit.current, error.tierLimit.adding, error.tierLimit.editor], [resource, current, 1, undefined]);
      return true;
    });
    assert.deepEqual(takeLimitHits().map(hit => hit.limit), [`tier_${resource}`]);
    if (resource === "bot") await db.query("update app_bots set paused = true where bot = 'other'");
  }
  assert.equal((await db.query("select owner from app_bots where bot='bot'")).rows[0].owner, "a");
});

test("accept rechecks live capacity after the preflight", async () => {
  const { db } = await world();
  // The receiver fills their last live place while Discord checks the incoming app.
  let fillPlace = false;
  const versions = new Versions(db);
  const tierGates = new TierGates({ db, mode: "on", resolveTier: async () => "plus" });
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status)
    values ('moving','a','one','moving','','unused','ready');
    update discord_bots set app='moving' where bot='bot';
    insert into app_bots(bot,owner) values ('second','b'),('third','b'),('fourth','b'),('fifth','b')`);
  for (const id of ["bot", "other", "second", "third", "fourth", "fifth"]) {
    const v = await versions.create(id, "", {});
    if (id !== "fifth") await versions.release(id, v.version);
  }
  const transfers = new BotTransfers({ db, tierGates, apps: { onTransferTeam: async () => {
    if (fillPlace) await versions.release("fifth", 1);
    return true;
  } } });
  const offer = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual(offer.problems, []);
  fillPlace = true;
  await assert.rejects(transfers.respond("b", "bot", offer.id, true), (error: unknown) => {
    assert.ok(error instanceof TierLimitError);
    assert.deepEqual([error.tierLimit.tier, error.tierLimit.resource, error.tierLimit.current], ["plus", "bot", 5]);
    return true;
  });
  assert.equal((await db.query("select owner from discord_apps where application_id='moving'")).rows[0].owner, "a");
});

test("the recipient's active apps include the incoming app at send and accept", async () => {
  const { db } = await world();
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status)
    select 'app'||i,case when i=0 then 'a' else 'b' end,'user'||i,'name','','unused','ready'
    from generate_series(0,25) i;
    update discord_bots set app='app0' where bot='bot'`);
  const transfers = new BotTransfers({ db, apps: { onTransferTeam: async () => true } });
  const details = { count: 26, limit: 25, adds: 1 };
  const { id, problems } = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual(await transfers.check("a", "bot", "b"), { problems: [] });
  assert.deepEqual(problems, [{ code: "over_apps" }]);
  assert.deepEqual((await transfers.view("b", "bot"))?.problems, [{ code: "over_apps", ...details }]);
  await assert.rejects(transfers.respond("b", "bot", id, true), { code: "over_apps", status: 409, details });
  await db.query("update discord_apps set status='deleted' where application_id='app1'");
  await transfers.respond("b", "bot", id, true);
});

test("a Discord verdict cannot authorize a different app attached during the check", async () => {
  const { db } = await world();
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status)
    values ('first','a','one','first','','unused','ready'),('second','a','two','second','','unused','ready');
    update discord_bots set app='first' where bot='bot'`);
  const checked: string[] = [];
  const transfers = new BotTransfers({ db, apps: { onTransferTeam: async (sql, app) => {
    assert.equal(sql, db);
    checked.push(app);
    await db.query("update discord_bots set app='second' where bot='bot'");
    return app === "first";
  } } });
  const send = () => transfers.send("a", "bot", "b", "bo");
  const { id, problems } = await send();
  assert.deepEqual(checked, ["first", "second"]);
  assert.deepEqual(problems, [{ code: "not_on_app_team" }]);
  await db.query("update discord_bots set app='first' where bot='bot'");
  await assert.rejects(transfers.respond("b", "bot", id, true), { code: "transfer_ended" });
  assert.equal((await db.query("select owner from app_bots where bot='bot'")).rows[0].owner, "a");
});

test("new code works before migration and the old secret insert still works afterwards", async () => {
  const oldDb = (await testDatabase({ upTo: "202611251600_bot_versions_blob_key.sql" })).pool();
  await oldDb.query(`insert into users(id,name) values ('a','Ada'),('b','Bo');
    insert into app_bots(bot,owner) values ('bot','a');
    insert into discord_bots(bot,name) values ('bot','tea');
    insert into bot_shares(bot) values ('bot');
    insert into bot_collaborators(bot,person) values ('bot','b')`);
  const sharing = new Sharing({ db: oldDb, publicUrl: "https://bots.example" });
  const bots = new Bots({ db: oldDb, admin: {} } as BotsDeps);
  assert.equal((await bots.list("a"))[0].sharing?.transfer, null);
  const beforeMigration = await sharing.view("a", "bot");
  assert.deepEqual([beforeMigration.transfer, beforeMigration.lastTransfer], [null, null]);
  const unavailable = { code: "transfers_unavailable", status: 503 };
  await assert.rejects(sharing.transfers.send("a", "bot", "b", "tea"), unavailable);
  await assert.rejects(sharing.transfers.check("a", "bot", "b"), unavailable);
  await assert.rejects(sharing.transfers.respond("b", "bot", "id", true), unavailable);
  const secrets = new BotSecrets({ db: oldDb, vault: { seal: async (_, v) => v, open: async (_, v) => v } });
  await secrets.set("bot", "DEMO", "fixture", ["example.com"], false, "a");
  await secrets.set("bot", "DEMO", undefined, ["example.org"], false, "a");
  const [oldSecret] = await secrets.list("bot");
  assert.deepEqual(oldSecret.hosts, ["example.org"]);
  assert.equal(oldSecret.setBy, null);
  assert.deepEqual(await secrets.list("bot", "b"), []);
  assert.equal(await secrets.remove("bot", "DEMO", undefined, "b"), false);
  await bots.recordInstall("a", "bot", "guild", null, "web", false);
  await oldDb.query("insert into discord_guilds(guild,name,installed) values ('guild','Old guild',true)");
  assert.deepEqual(await installServers(oldDb, { managesInstallServer: async () => false }, "a", null, "bot"), []);
  await communityCard(oldDb, "a");
  await referralsReport(oldDb, []);
  await rewardsReport(oldDb, []);
  await oldDb.query(`insert into bot_agents(bot,name,key,agent_id) values ('bot','one','k','agent1'), ('orphan','two','k','agent2')`);
  await transaction(oldDb, async sql => {
    await sql.query(readFileSync(new URL("../migrations/202611282219_bot_transfers.sql", import.meta.url), "utf8"));
    assert.equal((await sql.query("show lock_timeout")).rows[0].lock_timeout, "5s");
  });
  assert.deepEqual((await oldDb.query("select bot,subject from bot_agents order by bot")).rows,
    [{ bot: "bot", subject: "a" }, { bot: "orphan", subject: "bot:orphan" }]);
  await oldDb.query("insert into bot_secrets(bot,name,sealed) values ('bot','LEGACY','fixture')");
  assert.deepEqual((await oldDb.query("select name,set_by from bot_secrets order by name")).rows,
    [{ name: "DEMO", set_by: "a" }, { name: "LEGACY", set_by: "a" }]);
  assert.deepEqual((await oldDb.query("select installer_verified_at from bot_installs")).rows, [{ installer_verified_at: null }]);
  await bots.recordInstall("a", "bot", "verified-guild", null, "web", true);
  assert.deepEqual((await oldDb.query("select installer_verified_at > now() - interval '1 minute' as recent from bot_installs where guild='verified-guild'")).rows, [{ recent: true }]);
  const { id } = await sharing.transfers.send("a", "bot", "b", "tea");
  await sharing.transfers.respond("b", "bot", id, true);
  await oldDb.query("update bot_secrets set sealed='resealed' where name='DEMO'");
  assert.equal((await oldDb.query("select set_by from bot_secrets where name='DEMO'")).rows[0].set_by, "a");
  await assert.rejects(secrets.set("bot", "DEMO", undefined, ["other.example"], false, "b"), { code: "invalid_value" });
  await secrets.set("bot", "DEMO", "replacement", ["other.example"], false, "b");
  assert.equal((await oldDb.query("select set_by from bot_secrets where name='DEMO'")).rows[0].set_by, "b");
});

test("MCP checks three guilds sequentially, remembers refusals, retries errors and expires verified installs", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await world();
  await db.query(`insert into discord_guilds(guild,name,installed) select 'mcp'||i,'Server '||i,true from generate_series(1,5) i;
    insert into bot_installs(guild,owner,bot,via) select 'mcp'||i,'a','bot','web' from generate_series(1,5) i`);
  const calls: string[] = [];
  let busy = false, throttled = true, lostAccess = false;
  const list = async () => (await installServers(db, { managesInstallServer: async (_person, _app, guild) => {
    assert.equal(busy, false);
    busy = true;
    calls.push(guild);
    await Promise.resolve();
    busy = false;
    if (guild === "mcp2" && throttled) throw new RateLimitedError("/guilds/mcp2", 2_000);
    if (guild === "mcp1" || (lostAccess && guild === "mcp3")) throw new DiscordApiError("GET", "/guilds/test", 404, { code: 10004 });
    return true;
  } }, "a", null, "bot")).map(s => s.id).sort();
  assert.deepEqual(await list(), ["mcp3"]);
  assert.deepEqual(calls.splice(0), ["mcp1", "mcp2", "mcp3"]);
  assert.deepEqual((await db.query("select guild from install_manage_verdicts where owner='a'")).rows, [{ guild: "mcp3" }]);
  throttled = false;
  assert.deepEqual(await list(), ["mcp3", "mcp4", "mcp5"]);
  assert.deepEqual(calls.splice(0), ["mcp4", "mcp5"]);
  t.mock.timers.tick(2_001);
  assert.deepEqual(await list(), ["mcp2", "mcp3", "mcp4", "mcp5"]);
  assert.deepEqual(calls.splice(0), ["mcp2"]);
  await list();
  assert.deepEqual(calls, []);
  await db.query("update install_manage_verdicts set checked_at = now() - interval '8 days' where guild='mcp3'");
  t.mock.timers.tick(6 * 60_000);
  lostAccess = true;
  assert.deepEqual(await list(), ["mcp2", "mcp4", "mcp5"]);
  assert.deepEqual(calls, ["mcp1", "mcp3"]);
});

test("MCP caches refusals and throttling, and retries server and network failures", async () => {
  const { bots } = await world();
  for (const [guild, error, definitive] of [
    ["missing-guild", new DiscordApiError("GET", "/guilds/x", 404, { code: 10004 }), true],
    ["missing-member", new DiscordApiError("GET", "/members/x", 404, { code: 10007 }), true],
    ["missing-access", new DiscordApiError("GET", "/guilds/x", 403, { code: 50001 }), true],
    ["forbidden", new DiscordApiError("GET", "/guilds/x", 403, {}), true],
    ["gone", new DiscordApiError("GET", "/guilds/x", 404, {}), true],
    ["rate", new DiscordApiError("GET", "/guilds/x", 429, { retry_after: 2 }), true],
    ["outage", new DiscordApiError("GET", "/guilds/x", 503, {}), false],
    ["network", new TypeError("fetch failed"), false],
  ] as const) {
    await db.query("insert into discord_guilds(guild,name,installed) values ($1,$1,true)", [guild]);
    await bots.recordInstall("a", "bot", guild, null, "web", false);
    let checks = 0;
    const list = () => installServers(db, { managesInstallServer: async () => { checks++; throw error; } }, "a", null, "bot");
    assert.deepEqual(await list(), []);
    assert.deepEqual(await list(), []);
    assert.equal(checks, definitive ? 1 : 2, guild);
    await db.query("delete from bot_installs where guild=$1", [guild]);
  }
});

for (const [posted, off] of [[false, true], [true, true], [true, false]]) test(`only the renewal round settles a stuck spend (ledger entry: ${posted}, line off: ${off})`, async () => {
  const { transfers } = await world();
  let spends = 0;
  const payments = new MadeWithOff({ db, paidCredits: {
    skus: { sku: { pack500: "1", pack1000: "2", pack2500: "3", plan: "4" }, product: new Map() },
    applicationId: "test", wallet: async () => ({ credits: 100, plan: null }),
    spend: async () => { spends++; return true; },
  } });
  const { rows: [row] } = await db.query(`insert into made_with_off(bot,off,paid_through,renewing_from,updated_at)
    values ('bot',$1,now(),date_trunc('milliseconds',now() - interval '10 minutes'),now() - interval '10 minutes') returning renewing_from,paid_through`, [off]);
  if (posted) await db.query(`insert into end_user_ledger(tenant,end_user,kind,amount,idempotency_key,balance_after,created_at)
    values ('camel-bots','a','spend',$1,$2,0,1)`, [-microOfCredits(MADE_WITH_OFF_CREDITS), `entry:made-with:bot:${row.renewing_from.toISOString()}`]);
  const offer = await transfers.send("a", "bot", "b", "bo");
  assert.deepEqual(offer.problems, [{ code: "made_with_renewing" }]);
  await assert.rejects(transfers.respond("b", "bot", offer.id, true), { code: "made_with_renewing" });
  assert.deepEqual((await db.query("select renewing_from,paid_through from made_with_off where bot='bot'")).rows[0], row);
  assert.equal((await payments.round()).renewed, posted ? 1 : 0);
  const { rows: [settled] } = await db.query("select paid_through,renewing_from from made_with_off where bot='bot'");
  assert.equal(settled.renewing_from, null);
  if (posted) assert.ok(settled.paid_through.getTime() >= Date.now() + 29 * 86400_000);
  else assert.deepEqual(settled.paid_through, row.paid_through);
  await transfers.respond("b", "bot", offer.id, true);
  await payments.round();
  assert.equal(spends, 0);
});

test("a killed delete excludes transfers for fifteen minutes", async () => {
  const { transfers } = await world();
  const send = () => transfers.send("a", "bot", "b", "bo");
  await db.query(`update app_bots set deleting_at = now() - interval '14 minutes' where bot='bot';
    insert into deleted_bots(bot,owner,name,via,deleted_at) values ('bot','a','tea','page',now() - interval '14 minutes')`);
  await assert.rejects(send(), { code: "not_found" });
  await db.query(`update app_bots set deleting_at = now() - interval '16 minutes' where bot='bot';
    update deleted_bots set deleted_at=now() - interval '16 minutes' where bot='bot'`);
  const offer = await send();
  await transfers.respond("b", "bot", offer.id, true);
});

test("schema readiness crosses Worker pools only after the migration and only for their schema", async () => {
  let ready = false, reads = 0;
  const pool = (options: string) => ({ options: { connectionString: "postgres://test/db", options },
    query: async () => { reads++; return { rows: [{ ready }] }; } }) as unknown as Db;
  assert.equal(await hasTransferSchema(pool("schema1")), false);
  ready = true;
  assert.equal(await hasTransferSchema(pool("schema1")), true);
  ready = false;
  assert.equal(await hasTransferSchema(pool("schema1")), true);
  assert.equal(await hasTransferSchema(pool("schema2")), false);
  assert.equal(reads, 3);
});

test("a failed deletion note still lets the owner delete and excludes transfers during cleanup", async () => {
  const { transfers } = await world();
  await db.query("alter table deleted_bots add constraint reject_transfer_test_note check (bot <> 'bot') not valid");
  const bots = new Bots({ db, admin: { directory: {
    bot: async () => null, removeBot: async () => {
      await assert.rejects(transfers.send("a", "bot", "b", "bo"), { code: "not_found" });
      return [];
    },
  } }, dispatcher: { destroy: async () => {} } } as unknown as BotsDeps);
  try {
    await bots.remove("a", "bot", "page");
    assert.equal((await db.query("select 1 from app_bots where bot='bot'")).rowCount, 0);
  } finally { await db.query("alter table deleted_bots drop constraint reject_transfer_test_note"); }
});

test("the next agent use repairs a failed transfer hook using the same camelRun key", async () => {
  const { transfers } = await world();
  await db.query(`insert into bot_versions(bot,version,script,manifest) values ('bot',1,'','{"agents":{"helper":{"instructions":"Help"}}}');
    insert into bot_releases(bot, version) values ('bot',1);
    insert into bot_agent_definitions(bot,name,definition_id,revision,model) values ('bot','helper','v2',1,'stable')`);
  await db.query("insert into bot_agents(bot,name,key,agent_id,subject) values ('bot','helper',$1,'agt_existing','a')", [SMOKE_KEY]);
  const puts: Array<{ path: string; subject: string }> = [];
  let refuse = true;
  const agents = new BotAgents({ db, versions: new Versions(db), dailyUsd: 1, node: "test", model: "stable",
    camelRun: { url: "https://fixture.invalid", apiKey: "fixture", fetch: async (url, init) => {
      if (init?.method === "PUT") {
        puts.push({ path: new URL(String(url)).pathname, subject: JSON.parse(String(init.body)).toolIdentity.subject });
        if (refuse) return Response.json({ error: { message: "Unavailable" } }, { status: 503 });
        return Response.json({ id: "agt_existing" });
      }
      return Response.json({});
    } } });
  const { id } = await transfers.send("a", "bot", "b", "bo");
  await transfers.respond("b", "bot", id, true);
  await agents.ownershipChanged("bot");
  assert.equal((await db.query("select subject from bot_agents")).rows[0].subject, "a");
  refuse = false;
  await agents.smoke("bot", 0);
  await agents.smoke("bot", 0);
  assert.deepEqual(puts, Array(2).fill({ path: "/v2/agents/" + agents.agentKey("bot", "helper", SMOKE_KEY), subject: "b" }));
  assert.deepEqual((await db.query("select agent_id, subject from bot_agents")).rows, [{ agent_id: "agt_existing", subject: "b" }]);
});

test("an editor can list and remove only the secrets they set while they still have access", async () => {
  const { transfers, sharing } = await world();
  const secrets = new BotSecrets({ db, vault: { seal: async (_, value) => value, open: async () => assert.fail("opened a secret") } });
  const bots = new Bots({ db, admin: {}, secrets } as BotsDeps);
  const origin = "https://bots.example";
  let person = "a";
  const api = createApi({ bots, auth: { session: async () => ({ user: { id: person } }) },
    publicUrl: origin, discord: { clientId: "app", clientSecret: "test" } } as unknown as ApiConfig);
  const call = async (path = "", method = "GET", body?: unknown) => (await api(new Request(origin + "/api/bots/bot/secrets" + path, {
    method, headers: { origin, "x-requested-with": "fetch", "content-type": "application/json" },
    ...(body !== undefined && { body: JSON.stringify(body) }),
  })))!;
  const saved = await (await call("/OLD_KEY", "PUT", { value: "fixture-old", hosts: ["one.example"], inBody: true })).json();
  const second = await (await call("/SECOND_KEY", "PUT", { value: "fixture-two", hosts: [] })).json();
  const ada = { id: "a", name: "Ada" };
  assert.deepEqual((await (await call()).json()).secrets, [{ ...saved, setBy: ada }, { ...second, setBy: ada }]);
  await transfers.respond("b", "bot", (await transfers.send("a", "bot", "b", "bo")).id, true);
  person = "b";
  const fresh = await (await call("/NEW_KEY", "PUT", { value: "fixture-new", hosts: [] })).json();
  const legacy = await (await call("/LEGACY", "PUT", { value: "fixture-legacy", hosts: [] })).json();
  await db.query("update bot_secrets set set_by = null where bot = 'bot' and name = 'LEGACY'");
  const owner = await (await call()).json();
  assert.deepEqual(owner.secrets, [
    { ...legacy, setBy: null }, { ...fresh, setBy: { id: "b", name: "Bo" } },
    { ...saved, setBy: ada }, { ...second, setBy: ada },
  ]);
  assert.equal("mine" in owner, false);
  await db.query("update bot_secrets set set_by = 'former' where bot = 'bot' and name = 'LEGACY'");
  assert.deepEqual((await (await call()).json()).secrets[0], { ...legacy, setBy: { id: "former", name: null } });
  person = "a";
  assert.deepEqual((await (await call()).json()).secrets.map((s: { name: string }) => s.name), ["OLD_KEY", "SECOND_KEY"]);
  for (const body of [{ hosts: ["two.example"] }, { value: "replacement", hosts: [] }]) {
    assert.equal((await call("/OLD_KEY", "PUT", body)).status, 403);
  }
  assert.equal((await call("/NEW_KEY", "DELETE")).status, 404);
  assert.equal((await call("/SECOND_KEY", "DELETE")).status, 204);
  assert.deepEqual(await (await call()).json(), { mine: true, available: true, max: 25, secrets: [
    { name: "OLD_KEY", hosts: ["one.example"], inBody: true, updatedAt: saved.updatedAt },
  ] });
  assert.deepEqual((await db.query("select person,detail from bot_changes where kind='secret_removed'")).rows, [{ person: "a", detail: { name: "SECOND_KEY" } }]);
  await sharing.remove("b", "bot", "a");
  assert.equal((await call()).status, 404);
  assert.equal((await call("/OLD_KEY", "DELETE")).status, 404);
  assert.equal(await secrets.remove("bot", "OLD_KEY", undefined, "a"), false);
  person = "b";
  assert.equal((await call("/OLD_KEY", "DELETE")).status, 404);
});

for (const why of ["editor_left", "editor_removed", "unshared", "editor_banned"] as const) {
  test(`editor secrets are removed and audited with membership: ${why}`, async () => {
    const { sharing, transfers } = await world();
    const secrets = new BotSecrets({ db, vault: { seal: async (_, value) => value, open: async () => assert.fail("opened a secret") } });
    await secrets.set("bot", "FORMER", "fixture");
    await secrets.set("bot", "SECOND", "fixture");
    await transfers.respond("b", "bot", (await transfers.send("a", "bot", "b", "bo")).id, true);
    await secrets.set("bot", "CURRENT", "fixture");
    await secrets.set("other", "UNRELATED", "fixture");
    await db.query("update bot_secrets set set_by='a' where bot='other'");
    const counts = async (person: string) => Object.fromEntries((await sharing.view(person, "bot")).collaborators.map(c => [c.id, c.secrets]));
    assert.deepEqual(await counts("b"), { a: 2, c: 0 });
    assert.deepEqual(await counts("a"), { a: 2, c: undefined });
    assert.deepEqual(await counts("c"), { a: undefined, c: 0 });
    let actor: string | null = "b";
    if (why === "editor_banned") {
      actor = null;
      const result = await new Bans({ db }).banUser("a", { by: "operator", via: "ops-api" });
      assert.deepEqual(result.editorOf, ["bot"]);
    } else if (why === "unshared") {
      await secrets.set("bot", "THIRD", "fixture");
      await db.query("update bot_secrets set set_by='c' where name='THIRD'");
      await changesVia("web", () => sharing.unshare("b", "bot"));
    } else {
      actor = why === "editor_left" ? "a" : "b";
      await changesVia("web", () => sharing.remove(actor!, "bot", "a"));
    }
    assert.deepEqual(await secrets.names("bot"), ["CURRENT"]);
    assert.deepEqual(await secrets.names("other"), ["UNRELATED"]);
    assert.equal((await db.query("select 1 from bot_collaborators where bot='bot' and person='a'")).rowCount, 0);
    const removed = why === "unshared" ? ["FORMER", "SECOND", "THIRD"] : ["FORMER", "SECOND"];
    assert.deepEqual((await db.query(`select person, via, detail from bot_changes where bot='bot' and kind='secret_removed'
      order by detail->>'name'`)).rows, removed.map(name => ({ person: actor, via: actor && "web", detail: { name, why } })));
    if (why === "editor_removed") {
      for (const viewer of ["b", "c"]) {
        const history = await botHistory(db, viewer, await sharing.access(viewer, "bot"));
        const details = history.items.filter(c => c.kind === "secret_removed").map(c => c.detail);
        assert.deepEqual(details.map(detail => detail.why), [why, why]);
        assert.deepEqual(details.flatMap(detail => detail.secret ? [detail.secret] : []).sort(), viewer === "b" ? removed : []);
      }
    }
  });
}

test("accept keeps the promoted editor’s keys and the former owner’s keys", async () => {
  const { sharing, transfers } = await world();
  const secrets = new BotSecrets({ db, vault: { seal: async (_, value) => value, open: async () => assert.fail("opened a secret") } });
  await secrets.set("bot", "ADA_KEY", "fixture");
  await transfers.respond("b", "bot", (await transfers.send("a", "bot", "b", "bo")).id, true);
  await secrets.set("bot", "BO_KEY", "fixture");
  await db.query("update bot_transfers set ended_at = now() - interval '8 days' where outcome='accepted'");
  await transfers.respond("a", "bot", (await transfers.send("b", "bot", "a", "ada")).id, true);
  assert.deepEqual((await db.query("select name,set_by from bot_secrets order by name")).rows,
    [{ name: "ADA_KEY", set_by: "a" }, { name: "BO_KEY", set_by: "b" }]);
  assert.equal((await sharing.view("a", "bot")).collaborators.find(c => c.id === "b")?.secrets, 1);
  assert.equal((await db.query("select 1 from bot_changes where kind='secret_removed'")).rowCount, 0);
  // Even the team's removal method rolls back membership and keys together if the audit cannot commit.
  await db.query("alter table bot_changes add constraint fail_secret_audit check (kind <> 'secret_removed') not valid");
  try {
    await assert.rejects(sharing.removeByTeam("bot", "b"), { code: "23514" });
    assert.equal((await sharing.access("b", "bot")).role, "collaborator");
    assert.deepEqual(await secrets.names("bot"), ["ADA_KEY", "BO_KEY"]);
  } finally { await db.query("alter table bot_changes drop constraint fail_secret_audit"); }
  await sharing.removeByTeam("bot", "b");
  assert.deepEqual(await secrets.names("bot"), ["ADA_KEY"]);
  assert.deepEqual((await db.query("select detail from bot_changes where kind='secret_removed'")).rows,
    [{ detail: { name: "BO_KEY", why: "editor_banned" } }]);
});

test("the transfer limit sweep drops only windows older than a day", async () => {
  await world();
  await db.query(`insert into bot_transfer_limits(bot,bucket,started_at) values
    ('bot','accept:old',now()-interval '25 hours'), ('bot','check:a',now()-interval '23 hours'), ('other','check:b',now())`);
  await pruneTransferLimits(db);
  assert.deepEqual((await db.query("select bucket from bot_transfer_limits order by bucket")).rows, [{ bucket: "check:a" }, { bucket: "check:b" }]);
});

test("transfer check enforces owner access, editor selection and the shared per-owner/bot limit", async () => {
  const { sharing, bots } = await world();
  const origin = "https://bots.example";
  let person: string | undefined;
  const api = createApi({ bots, builder: { sharing }, auth: { session: async () => person && { user: { id: person } } },
    publicUrl: origin, discord: { clientId: "app", clientSecret: "test" } } as unknown as ApiConfig);
  const check = async (query = "?to=b") => (await api(new Request(origin + "/api/bots/bot/transfer/check" + query)))!;
  assert.equal((await check()).status, 401);
  person = "d";
  assert.equal((await check()).status, 404);
  person = "c";
  const denied = await check();
  assert.equal(denied.status, 403);
  assert.deepEqual(await denied.json(), { error: { code: "owner_only", message: "Only the bot's owner can transfer ownership" } });
  person = "a";
  assert.equal((await check("")).status, 400);
  const absent = await check("?to=d");
  assert.equal(absent.status, 404);
  assert.deepEqual(await absent.json(), { error: { code: "not_found", message: "No such editor on this bot." } });
  await db.query(`insert into voice_calls(app,guild,bot,channel,state) values ('app','g','bot','v','live');
    insert into bot_webhooks(bot,name,token,source) select 'other','hook'||i,'unused','dynamic' from generate_series(1,100) i`);
  const visible = { problems: [{ code: "voice_live" }] };
  assert.deepEqual(await (await check()).json(), visible);
  // Adding one webhook to the offered bot crosses the editor's cap. The same owner sees the same response.
  await db.query("insert into bot_webhooks(bot,name,token,source) values ('bot','extra','unused','dynamic')");
  assert.deepEqual(await (await check()).json(), visible);
  const another = new BotTransfers({ db });
  // The non-editor lookup and both successful checks used this owner's first three attempts.
  for (let i = 3; i < 30; i++) await another.check("a", "bot", "c");
  const limited = await check();
  assert.equal(limited.status, 429);
  assert.deepEqual(await limited.json(), { error: { code: "rate_limited", message: "Too many transfer attempts. Try again in a minute.", retryAfter: 60 } });
  await db.query("update bot_transfer_limits set started_at = now() - interval '61 seconds'");
  assert.equal((await check()).status, 200);
});

test("wrong accounts and blocked accepts take no ownership locks; failed attempts count only for that transfer", async () => {
  const { transfers } = await world();
  const { id } = await transfers.send("a", "bot", "b", "bo");
  await db.query("insert into voice_calls(app,guild,bot,channel,state) values ('app','g','bot','v','live')");
  const preflight = new BotTransfers({ db: { query: db.query.bind(db), connect: () => assert.fail("started a locking transaction") } as unknown as Db });
  await assert.rejects(preflight.cancel("c", "bot"), { code: "owner_only" });
  await assert.rejects(preflight.send("d", "bot", "b", "bo"), { code: "not_found" });
  await assert.rejects(preflight.respond("c", "bot", id, false), { code: "transfer_ended" });
  await assert.rejects(preflight.respond("a", "bot", id, true), { code: "transfer_ended" });
  for (let i = 0; i < 10; i++) await assert.rejects(preflight.respond("b", "bot", id, true), { code: "voice_live" });
  await db.query("delete from voice_calls");
  await assert.rejects(transfers.respond("b", "bot", id, true), { code: "rate_limited", status: 429 });
  await transfers.cancel("a", "bot");
  const next = await transfers.send("a", "bot", "c", "cy");
  await transfers.respond("c", "bot", next.id, true);
});

for (const optIn of [false, true]) test(`transferred paid days last until expiry and renew only on opt-in (optIn=${optIn})`, async () => {
  const { transfers } = await world();
  const charges: string[] = [];
  const payments = new MadeWithOff({ db, paidCredits: {
    skus: { sku: { pack500: "1", pack1000: "2", pack2500: "3", plan: "4" }, product: new Map() },
    applicationId: "test", wallet: async () => ({ credits: 100, plan: null }),
    spend: async person => { charges.push(person); return true; },
  } });
  const { rows: [paid] } = await db.query("insert into made_with_off(bot,off,paid_through) values ('bot',true,now()+interval '5 minutes') returning paid_through");
  const offer = await transfers.send("a", "bot", "b", "bo");
  assert.equal((await transfers.view("b", "bot"))?.facts.madeWithReturns, false);
  await transfers.respond("b", "bot", offer.id, true);
  await payments.round();
  const view = await payments.view("b", "bot");
  assert.deepEqual([view.shown, view.why, view.until, charges], [false, "paid", paid.paid_through.toISOString(), []]);
  if (optIn) await payments.set("b", "bot", false, 0);
  await db.query("update made_with_off set paid_through=now()-interval '1 second' where bot='bot'");
  await payments.round();
  assert.deepEqual(charges, optIn ? ["b"] : []);
  assert.equal((await payments.view("b", "bot")).shown, !optIn);
});

test("a named MCP server bypasses the listing cap and cached permission, except for a recent verified install", async t => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await world();
  await db.query(`insert into discord_guilds(guild,name,installed) select 'bound'||i,'Bound '||i,true from generate_series(1,5) i;
    insert into discord_bindings(bot,guild) select 'bot','bound'||i from generate_series(1,5) i`);
  const asked: string[] = [];
  let manages = false;
  const list = (requested?: string) => installServers(db, { managesInstallServer: async (owner, app, guild, bot) => {
    assert.deepEqual([owner, app, bot], ["a", null, "bot"]);
    asked.push(guild);
    return manages;
  } }, "a", null, "bot", requested);
  await list();
  assert.deepEqual(asked.splice(0), ["bound1", "bound2", "bound3"]);
  await list("Bound 5");
  assert.deepEqual(asked.splice(0), ["bound5"]);
  manages = true;
  assert.deepEqual((await list("bound5")).map(s => s.id), ["bound5"]);
  assert.deepEqual(asked.splice(0), ["bound5"]);
  t.mock.timers.tick(6 * 60_000); // The isolate has forgotten. A binding-only yes survives in Postgres.
  assert.ok((await list()).some(s => s.id === "bound5"));
  assert.deepEqual(asked.splice(0), ["bound1", "bound2", "bound3"]);
  manages = false;
  assert.ok(!(await list("bound5")).some(s => s.id === "bound5"));
  assert.deepEqual(asked.splice(0), ["bound5"]);
  await db.query("insert into bot_installs(bot,owner,guild,installer_verified_at) values ('bot','a','bound5',now())");
  assert.ok((await list("bound5")).some(s => s.id === "bound5"));
  assert.deepEqual(asked, []);
  await db.query("update bot_installs set at=now()-interval '31 minutes'");
  assert.ok(!(await list("bound5")).some(s => s.id === "bound5"));
  assert.deepEqual(asked, ["bound5"]);
});

test("MCP permission requests identify the bot and person to the shared Discord guard", async () => {
  const seen: string[][] = [];
  const bots = new Bots({ db, admin: {}, rest: { get: async (path: string, options: { who(): string; actor(): string }) => {
    seen.push([path, options.who(), options.actor()]);
    return path.includes("/members/") ? { roles: [] } : { id: "guild", owner_id: "other", roles: [] };
  } } } as unknown as BotsDeps);
  await bots.managesInstallServer("a", null, "guild", "bot");
  assert.deepEqual(seen, [["/guilds/guild", "bot", "a"], ["/guilds/guild/members/a", "bot", "a"]]);
});

test("a public-add notice queued before acceptance is delivered to the current owner", async () => {
  const { transfers } = await world();
  await db.query(`insert into permission_notices(bot,user_id,channels,via,result,kind,incident)
    values ('bot','a','{}','dm','pending','public_add_queue','guild'),
           ('bot','a','{}','dm','pending','public_add','guild')`);
  const recipients: string[] = [];
  const notices = new OwnerNotices({ db, publicUrl: "https://bots.example", rest: {
    post: async (path: string, options: { body: { recipient_id: string } }) => {
      if (path === "/users/@me/channels") recipients.push(options.body.recipient_id);
      return { id: "dm" };
    },
  } } as unknown as OwnerNoticesOptions);
  await transfers.respond("b", "bot", (await transfers.send("a", "bot", "b", "bo")).id, true);
  assert.equal(await notices.deliverPublicAdds(), 1);
  assert.deepEqual(recipients, ["b"]);
  assert.deepEqual((await db.query("select user_id,result from permission_notices where kind='public_add'")).rows, [{ user_id: "b", result: "sent" }]);
  assert.equal(await notices.deliverPublicAdds(), 0);
});

test("acceptance between claiming and sending discards both old-owner channels", async () => {
  const { transfers } = await world();
  const { id } = await transfers.send("a", "bot", "b", "bo");
  await db.query(`update users set email=id || '@example.invalid' where id in ('a','b');
    insert into permission_notices(bot,user_id,channels,via,result,kind,incident)
    values ('bot','a','{}','dm','pending','public_add_queue','guild')`);
  // Accept immediately after the old owner's claims commit, before delivery takes its advisory lock.
  let accepted = false;
  const noticeDb = { query: db.query.bind(db), connect: async () => {
    if (!accepted && (await db.query("select 1 from permission_notices where kind='public_add' and result='pending'")).rowCount === 2) {
      await transfers.respond("b", "bot", id, true);
      accepted = true;
    }
    return db.connect();
  } };
  const recipients: string[] = [];
  const notices = new OwnerNotices({ db: noticeDb, publicUrl: "https://bots.example",
    mail: { from: "notices@example.invalid", mailer: { send: async (mail: { to: string[] }) => { recipients.push(...mail.to); } } },
    rest: { post: async (path: string, options: { body: { recipient_id: string } }) => {
      if (path === "/users/@me/channels") recipients.push(options.body.recipient_id);
      return { id: "dm" };
    } },
  } as unknown as OwnerNoticesOptions);
  assert.equal(await notices.deliverPublicAdds(), 0);
  assert.equal(accepted, true);
  assert.deepEqual(recipients, []);
  assert.equal(await notices.deliverPublicAdds(), 2);
  assert.deepEqual(recipients, ["b", "b@example.invalid"]);
});

test("a DM in flight allows bot row updates and makes acceptance wait until the DM is sent", async () => {
  const { transfers } = await world();
  const { id } = await transfers.send("a", "bot", "b", "bo");
  await db.query(`insert into permission_notices(bot,user_id,channels,via,result,kind,incident)
    values ('bot','a','{}','dm','pending','public_add_queue','guild')`);
  const contender = new pg.Pool({ connectionString: db.options.connectionString, lock_timeout: 250 });
  try {
    const recipients: string[] = [];
    const notices = new OwnerNotices({ db, publicUrl: "https://bots.example", rest: {
      post: async (path: string, options: { body: { recipient_id: string } }) => {
        if (path === "/users/@me/channels") {
          await contender.query("select 1 from app_bots where bot='bot' for update nowait");
          await assert.rejects(new BotTransfers({ db: contender }).respond("b", "bot", id, true), { code: "55P03" });
          recipients.push(options.body.recipient_id);
        } else {
          assert.equal((await contender.query("select owner from app_bots where bot='bot'")).rows[0].owner, recipients[0]);
        }
        return { id: "dm" };
      },
    } } as unknown as OwnerNoticesOptions);
    assert.equal(await notices.deliverPublicAdds(), 1);
    assert.deepEqual(recipients, ["a"]);
    await transfers.respond("b", "bot", id, true);
    assert.equal((await contender.query("select owner from app_bots where bot='bot'")).rows[0].owner, "b");
  } finally { await contender.end(); }
});

test("Discord's team lookup skips an unready token and attributes a ready check to the bot", async t => {
  await world();
  await db.query(`insert into discord_apps(application_id,owner,bot_user_id,name,public_key,token,status)
    values ('guard-app','a','user','Test','','fixture','disabled')`);
  let opened = 0;
  const apps = new DiscordApps({ db, publicUrl: "https://bots.example", sharedApplicationId: "shared",
    vault: { open: async () => { opened++; return "fixture"; }, seal: async () => "fixture" } });
  const lookup = t.mock.method(DiscordRest.prototype, "get", async (_path: string, opts: { who(): string; actor(): string }) => {
    assert.deepEqual([opts.who(), opts.actor()], ["bot", "a"]);
    return { id: "guard-app", owner: { id: "b" } };
  });
  const check = () => apps.onTransferTeam(db, "guard-app", "a", "b", "bot");
  assert.equal(await check(), undefined);
  assert.equal(opened, 0);
  assert.equal(lookup.mock.callCount(), 0);
  await db.query("update discord_apps set status='ready' where application_id='guard-app'");
  assert.equal(await check(), true);
  assert.equal(lookup.mock.callCount(), 1);
  const unauthorized = new DiscordApiError("GET", "/applications/@me", 401, {});
  lookup.mock.mockImplementationOnce(async () => {
    await db.query("update discord_apps set token_generation=token_generation+1 where application_id='guard-app'");
    throw unauthorized;
  });
  await assert.rejects(check(), { status: 401 });
  assert.equal((await db.query("select status from discord_apps where application_id='guard-app'")).rows[0].status, "ready");
  lookup.mock.mockImplementation(async () => { throw unauthorized; });
  await assert.rejects(check(), { status: 401 });
  assert.equal((await db.query("select status from discord_apps where application_id='guard-app'")).rows[0].status, "needs_token");
  assert.equal(await check(), undefined);
  assert.equal(lookup.mock.callCount(), 3);
});

test("accepting a transfer rotates all existing bot_webhooks tokens so outgoing owner's URLs are invalidated", async () => {
  const { transfers } = await world();
  await db.query("insert into bot_webhooks(bot, name, token, source) values ('bot', 'github', 'old-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'dynamic'), ('bot', 'stripe', 'old-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 'manifest')");
  const offer = await transfers.send("a", "bot", "b", "bo");
  await transfers.respond("b", "bot", offer.id, true);
  const { rows } = await db.query<{ name: string; token: string }>("select name, token from bot_webhooks where bot = 'bot' order by name");
  assert.equal(rows.length, 2);
  assert.notEqual(rows[0]!.token, "old-token-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
  assert.notEqual(rows[1]!.token, "old-token-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb");
  assert.match(rows[0]!.token, /^[\w-]{43}$/);
  assert.match(rows[1]!.token, /^[\w-]{43}$/);
  assert.notEqual(rows[0]!.token, rows[1]!.token);
});
