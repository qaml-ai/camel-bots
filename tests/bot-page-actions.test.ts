import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { format } from "node:util";
import type { ToolContext } from "@camelai/run";
import { Auth } from "../src/api/auth.ts";
import { editorInviteReplay, inviteEditor, removeBotSecret, turnOffPublicLink } from "../src/api/bot-page-actions.ts";
import { botPageUrl, pagePausedSchedules } from "../src/api/bot-page-view.ts";
import { Bots, type BotsDeps } from "../src/api/bots.ts";
import { Builder } from "../src/api/builder.ts";
import { PublicLinks } from "../src/api/public-links.ts";
import { Sharing } from "../src/api/sharing.ts";
import { BotSecrets } from "../src/app/bot-secrets.ts";
import { transaction } from "../src/db.ts";
import { LocalTokenVault, PgBotDirectory } from "../src/discord/index.ts";
import { lockPublicBot } from "../src/discord/public-consent.ts";
import { clip } from "../src/ops/events.ts";
import { transcriptRow } from "../src/ops/transcripts.ts";
import { testDatabase } from "./storage-helpers.ts";
import { relayedApproval } from "./builder-approvals-fixture.ts";

const publicUrl = "https://bots.example";
const bot = { id: "b0123456789abcdef", name: "mochi" };
const owner = "ada", editor = "sam";
const target = { person: owner, bot };

test("ops errors and support transcripts hide the invite in the builder's reply", () => {
  const token = randomBytes(32).toString("base64url");
  const reply = `Send @leo this link: ${publicUrl}/join/${token}`;
  const transcript = transcriptRow({ index: 0, message: { role: "assistant", content: reply } });
  for (const text of [transcript.text, clip(new Error(reply)), clip(`/api/bot-invites/${token}/join`)]) {
    assert.ok(!text.includes(token), "ops exposed the invite");
    assert.match(text, /\[invite removed\]/);
  }
});

test("ops and support text redact inbound webhook tokens in absolute URLs and bare paths", () => {
  const token = randomBytes(32).toString("base64url");
  const path = `/hooks/${bot.id}/scored-event/`;
  const text = `Post to ${publicUrl}${path}${token}?event=win or ${path}${token}.`;
  const expected = text.replaceAll(token, "[webhook token removed]");
  assert.ok(clip(new Error(text), 1000) === expected);
  assert.ok(transcriptRow({ index: 0, message: { role: "assistant", content: text } }).text === expected);
});

test("bot page text hides both forms of an editor invite", () => {
  const token = randomBytes(32).toString("base64url");
  const pause = { name: "daily", failures: 1, pausedAt: "2026-11-23T00:00:00Z" };
  for (const path of [`/join/${token}`, `/api/bot-invites/${token}`]) {
    for (const prefix of ["", publicUrl]) {
      const result = pagePausedSchedules([{ ...pause, reason: `See ${prefix}${path} for details.` }]);
      assert.equal(result.items[0]?.why, "See [private link] for details.");
    }
  }
});

test("the bot page actions use the owner's web services", async t => {
  const db = (await testDatabase()).pool();
  const vault = new LocalTokenVault(randomBytes(32)), secrets = new BotSecrets({ db, vault });
  const directory = new PgBotDirectory(db);
  const bots = new Bots({ db, admin: { directory, registrar: { syncGuild: async () => {} } }, secrets } as unknown as BotsDeps);
  const publicLinks = new PublicLinks({ db, bots, publicUrl });
  const deps = { db, bots, publicUrl, publicLinks };
  const sharing = new Sharing(deps);
  const auth = new Auth({ db, publicUrl, sessionSecret: randomBytes(32).toString("hex"), clientId: "test", clientSecret: "test" });
  const builder = new Builder({
    ...deps, auth, credits: null as never,
    camelRun: { url: "https://run.example", apiKey: "test", fetch: async () => Response.json({ id: "run-1", idempotencyKey: "user-run", agentId: "builder-ada" }) },
    v2Tenant: { tenantId: "test", apiKey: "test", url: "https://run.example/v2" },
  });

  await db.query("insert into users (id, name, username) values ('ada', 'Ada', 'ada'), ('sam', 'Sam', 'sam'), ('leo', 'Leo', 'leo'), ('kai', 'Kai', 'kai')");
  await db.query("insert into app_bots (bot, owner) values ($1, $2)", [bot.id, owner]);
  await directory.createBot(bot);
  await db.query("insert into bot_shares (bot) values ($1)", [bot.id]);
  await db.query("insert into bot_collaborators (bot, person) values ($1, $2)", [bot.id, editor]);

  // Exercise the same Postgres-backed replay used by the builder tool registrations.
  const caller = { owner, agent: "builder-ada" };
  const unexpected = async (): Promise<never> => { throw new Error("Unexpected input"); };
  const context = (key: string): ToolContext => ({ idempotencyKey: key, callId: randomBytes(8).toString("hex"),
    signal: new AbortController().signal, progress: () => {}, confirm: unexpected, ask: unexpected, requireUrl: unexpected });
  const once = <T>(tool: string, key: string, act: () => Promise<T>) =>
    builder["once"](context(key), caller, tool, act, async kept => kept);
  const count = async (kind: string) => (await db.query("select count(*)::int as n from bot_changes where bot = $1 and kind = $2", [bot.id, kind])).rows[0].n;

  await t.test("a retried invite returns the same private link, only for that username, for seven days", async sub => {
    const logs: string[] = [];
    for (const method of ["log", "info", "warn", "error", "debug"] as const) {
      sub.mock.method(console, method, (...args: unknown[]) => { logs.push(format(...args)); });
    }
    const invite = () => {
      const ctx = context("invite-leo");
      const replay = editorInviteReplay(auth, caller.agent + ":" + ctx.idempotencyKey);
      return builder["once"](ctx, caller, "invite_editor",
        async () => replay.keep(await inviteEditor(deps, { ...target, username: " @LEO " })), replay.answer);
    };
    const [made, retry] = await Promise.all([invite(), invite()]);
    assert.ok(retry.card === made.card && retry.link === made.link && !JSON.stringify(retry).includes("/join/"));
    const { card, link: placeholder, expiresAt, whatHappened, ...shown } = made;
    assert.ok(placeholder === "shown on the card", "the tool result should contain the placeholder");
    const { url: link } = await builder.editorInviteCard(owner, bot.id, card);
    await assert.rejects(() => builder.editorInviteCard(editor, bot.id, card), { status: 404 });
    await assert.rejects(() => builder.editorInviteCard(owner, "another-bot", card), { status: 404 });
    assert.ok(!JSON.stringify(made).includes("/join/"));
    assert.ok(whatHappened === "The card shows the link; don't repeat it.", "reply should refer to the card");
    assert.ok(retry.whatHappened === whatHappened, "retry must give the same reply instructions");
    assert.deepEqual(shown, { bot, username: "leo", editorsLink: botPageUrl(publicUrl, bot.id, "editors"),
      hasSecrets: false, unboundSecrets: [] });
    const url = new URL(link);
    assert.ok(url.origin === publicUrl && /^\/join\/[\w-]{43}$/.test(url.pathname));
    const token = url.pathname.slice("/join/".length);
    const { rows } = await db.query("select created_at, expires_at from bot_invites where bot = $1", [bot.id]);
    assert.equal(rows.length, 1);
    assert.equal(Date.parse(expiresAt), rows[0].expires_at.getTime());
    assert.equal(Date.parse(expiresAt) - rows[0].created_at.getTime(), 7 * 86_400_000);
    assert.equal(await count("invite_made"), 1);
    assert.equal((await sharing.invitation(token, "kai")).status, "not_for_you");
    await assert.rejects(() => sharing.join("kai", token), { code: "not_for_you" });
    assert.equal((await sharing.join("leo", token)).role, "collaborator");
    assert.equal((await db.query("select joined from bot_invites where bot = $1", [bot.id])).rows[0].joined, 1);
    await sharing.remove(owner, bot.id, "leo");
    await assert.rejects(() => sharing.join("leo", token), { code: "invite_used" });
    const replayRows = (await db.query("select result from builder_calls where tool = 'invite_editor'")).rows;
    const history = (await db.query("select detail from bot_changes where bot = $1", [bot.id])).rows;
    assert.ok(logs.some(line => line.includes("bot_invite_made")));
    for (const record of [logs.join("\n"), JSON.stringify(history), JSON.stringify(replayRows)]) {
      assert.ok(!record.includes(token) && !record.includes("/join/"), "private invite reached a log or replay row");
    }
    for (const [username, message] of [
      ["two words", "That doesn't look like a Discord username. It's the @name on their profile, with no spaces."],
      ["@ADA", "That's your username. Type theirs."], ["@SAM", "@sam is already an editor."],
    ]) await assert.rejects(() => inviteEditor(deps, { ...target, username }), { message });
  });

  const name = "SCORE_KEY", value = randomBytes(24).toString("hex");
  await secrets.set(bot.id, name, value, ["old.example"], true);
  await secrets.set(bot.id, "OTHER_KEY", randomBytes(16).toString("hex"), []);
  const secretLink = botPageUrl(publicUrl, bot.id, "secrets");

  await t.test("an editor cannot remove another person’s secret or change owner-only settings", async () => {
    const asEditor = { bot, person: editor };
    const before = await secrets.list(bot.id);
    for (const act of [
      () => inviteEditor(deps, { ...asEditor, username: "kai" }),
      () => turnOffPublicLink(deps, { ...asEditor, leaveServers: true }),
    ]) await assert.rejects(act, { status: 403, code: "owner_only", message: /Only the bot's owner can/ });
    await assert.rejects(removeBotSecret(deps, { ...asEditor, name, approvedAt: Date.now() }), { status: 404, code: "not_found" });
    assert.deepEqual(await secrets.list(bot.id), before);
    assert.equal(await count("invite_made"), 1);
    for (const kind of ["public_link_on", "public_link_off", "secret_set", "secret_removed"]) assert.equal(await count(kind), 0);
  });

  await t.test("an invite names only the secrets that stop working when an editor joins", async sub => {
    const opened = sub.mock.method(vault, "open", async () => { throw new Error("Unexpected value read"); });
    const invite = () => inviteEditor(deps, { ...target, username: "kai" });
    const bound = await invite();
    assert.equal(bound.hasSecrets, true);
    assert.deepEqual(bound.unboundSecrets, []);
    assert.equal(bound.secretsLink, undefined);

    // NULL is a legacy key with no sites. [] and platform-only keys keep working for shared bots.
    await secrets.set(bot.id, "STRIPE_WEBHOOK_SECRET", value, []);
    await db.query("update bot_secrets set hosts = null where bot = $1 and name in ($2, 'STRIPE_WEBHOOK_SECRET')", [bot.id, name]);
    const one = await invite();
    assert.deepEqual(one.unboundSecrets, ["SCORE_KEY"]);
    assert.equal(one.secretsLink, secretLink);
    await db.query("update bot_secrets set hosts = null where bot = $1 and name = 'OTHER_KEY'", [bot.id]);
    const two = await invite();
    assert.deepEqual(two.unboundSecrets, ["OTHER_KEY", "SCORE_KEY"]);
    assert.equal(two.secretsLink, secretLink);
    for (const result of [bound, one, two]) {
      assert.ok(!JSON.stringify(result).includes(value), "invite exposed a saved value");
      assert.ok(result.whatHappened === "The card shows the link; don't repeat it.", "reply should refer to the card");
    }
    assert.equal(opened.mock.callCount(), 0);
    await secrets.remove(bot.id, "STRIPE_WEBHOOK_SECRET");

    sub.mock.method(bots, "secrets", async () => { throw new Error(value); });
    const partial = await invite();
    assert.equal(partial.hasSecrets, null);
    assert.ok(partial.whatHappened === "The card shows the link; don't repeat it.", "reply should refer to the card");
    assert.equal(partial.secretsLink, secretLink);
    assert.ok(!JSON.stringify(partial).includes(value));
    assert.equal((await sharing.invitation(partial.link.split("/").at(-1)!, "kai")).status, "ok");
  });

  await t.test("removal names what remains and a replay leaves a replacement alone", async sub => {
    // In this fixture the owner clicks after each save.
    const removeSecret = (name: string) => removeBotSecret(deps, { ...target, name, approvedAt: Date.now() + 1000 });
    const remove = () => once("remove_bot_secret", "trash", () => removeSecret(name));
    const removed = await remove();
    assert.ok(!JSON.stringify(removed).includes(value));
    assert.deepEqual(removed, { bot, name, remaining: ["OTHER_KEY"], link: secretLink, whatHappened: "OTHER_KEY is still saved." });
    await secrets.set(bot.id, name, value, []);
    assert.deepEqual(await remove(), removed);
    assert.deepEqual(await secrets.names(bot.id), ["OTHER_KEY", name]);
    assert.equal(await count("secret_removed"), 1);
    await removeSecret("OTHER_KEY");
    const last = await removeSecret(name);
    assert.deepEqual(last.remaining, []);
    assert.equal(last.whatHappened, "No secrets are left.");
    // The delete commits before the list is read. A failed list still reports that deletion.
    await secrets.set(bot.id, name, value, []);
    sub.mock.method(bots, "secrets", async () => { throw new Error(value); });
    const partial = await removeSecret(name);
    assert.equal(partial.remaining, null);
    assert.equal(partial.whatHappened, "Open Secrets to see what's left.");
    assert.ok(!JSON.stringify(partial).includes(value));
    await assert.rejects(() => removeSecret(name), { code: "not_found" });
    await assert.rejects(() => removeSecret(value),
      { code: "not_found", message: "Couldn't find that bot or secret." });
    sub.mock.method(bots, "removeSecret", async () => { throw new Error(value); });
    await assert.rejects(() => removeSecret(name),
      error => error instanceof Error && !error.message.includes(value) && /Check Secrets/.test(error.message));
  });

  await t.test("taking over an unfinished remove_bot_secret call keeps a secret saved after approval", async () => {
    const key = "crashed-removal", name = "RETRY_KEY", at = Date.now() - 6 * 60_000;
    await db.query("insert into builder_agents (owner, agent, setup, runtime, v2_agent) values ($1, $2, '', 'v2', $2)", [owner, caller.agent]);
    const ctx = { ...context(key), identity: { user: owner, subject: owner, tenant: "test", agent: caller.agent, requestId: "run-1",
      context: { builder: "user" }, approval: { input: await relayedApproval(db, owner, "remove-retry-key"), by: { id: owner }, at } } };
    const tool = builder.toolset().remove_bot_secret;
    const remove = async () => tool.execute({ bot: bot.id, name }, ctx);
    const before = await count("secret_removed");
    await secrets.set(bot.id, name, value, []);
    await db.query("update bot_secrets set updated_at = $3 where bot = $1 and name = $2", [bot.id, name, new Date(at - 1000)]);
    await remove();
    // A crash after the delete and before once saved its result leaves this stale claim.
    await db.query("update builder_calls set result = null, created_at = $2 where key = $1", [caller.agent + ":" + key, new Date(at)]);
    await secrets.set(bot.id, name, randomBytes(24).toString("hex"), []);
    await assert.rejects(remove, { code: "secret_changed", message: /saved again after you approved/ });
    assert.deepEqual(await secrets.names(bot.id), [name]);
    assert.equal(await count("secret_removed"), before + 1);
  });

  await t.test("an editor gets a removal card only for their own secret", async sub => {
    const name = "PERSONAL_KEY", foreign = "OWNER_KEY";
    await secrets.set(bot.id, foreign, value, [], false, owner);
    await secrets.set(bot.id, name, value, []);
    await db.query("update bot_secrets set set_by = $3 where bot = $1 and name = $2", [bot.id, name, editor]);
    const answer = sub.mock.method(builder, "answerInput", async () => {});
    const declined = (name: string) => builder.declineUnknownBot(editor, {
      id: "card", agent: "builder-sam", kind: "approval", detail: { tool: "bot__remove_bot_secret", arguments: { bot: bot.id, name } },
    });
    assert.equal(await declined(name), false);
    assert.equal(await declined(foreign), true);
    assert.equal(answer.mock.callCount(), 1);
    const remove = (name: string) => removeBotSecret(deps, { person: editor, bot, name, approvedAt: Date.now() + 1000 });
    await assert.rejects(() => remove(foreign), { code: "not_found" });
    const removed = await remove(name);
    assert.deepEqual(removed.remaining, []);
    assert.equal(removed.whatHappened, "You have no secrets left on this bot.");
    assert.ok((await secrets.names(bot.id)).includes(foreign));
  });

  // The owner turns it on through Share. Only turning it off is a builder action.
  const onFromShare = () => publicLinks.turnOn(bot.id, owner);
  const alreadyOff = { code: "link_already_off", message: "The public link is already off." };
  const removeFromShare = { ...alreadyOff, message: `The public link is already off. To remove the bot from those servers, open Share: ${botPageUrl(publicUrl, bot.id, "share")}` };
  await t.test("a link that was never on, and a bot on its own app, refuse the card", async () => {
    await assert.rejects(() => turnOffPublicLink(deps, target), alreadyOff);
    await assert.rejects(() => turnOffPublicLink({ ...deps, publicLinks: undefined }, target),
      { code: "public_links_off", message: "Public links are off." });
    await db.query("insert into bot_versions (bot, version, script, source_hash, manifest) values ($1, 1, '', 'live', $2)", [bot.id, { storage: "server" }]);
    await db.query("insert into bot_releases (bot, version) values ($1, 1)", [bot.id]);
    const app = "500000000000000001", carried = "100000000000000009";
    await db.query("insert into discord_apps (application_id, owner, bot_user_id, name, public_key, token, status) values ($1,$2,$1,'Own','test','test','ready')", [app, owner]);
    await onFromShare();
    await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot.id, carried]);
    await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [bot.id, carried]);
    await directory.setApp(bot.id, app);
    await assert.rejects(() => turnOffPublicLink(deps, { ...target, leaveServers: true }),
      { code: "own_app", message: "mochi has its own app, so use that app's link." });
    assert.equal(await count("public_link_off"), 0);
    assert.ok(await directory.binding(bot.id, carried));
    await directory.setApp(bot.id, null);
    await publicLinks.turnOff(bot.id, owner, true);
  });

  await t.test("turning off a suspended link clears the saved switch", async () => {
    await onFromShare();
    await db.query("update discord_bots set name = 'moderator' where bot = $1", [bot.id]);
    assert.equal((await publicLinks.view(bot.id)).on, false);
    await turnOffPublicLink(deps, target);
    await db.query("update discord_bots set name = $2 where bot = $1", [bot.id, bot.name]);
    assert.equal((await publicLinks.view(bot.id)).on, false);
    await assert.rejects(() => turnOffPublicLink(deps, target), alreadyOff);
  });

  await t.test("turning off keeps link-added servers unless the owner asks to leave them", async () => {
    const mine = "100000000000000001", other = "100000000000000002";
    await db.query("insert into discord_bindings (bot, guild) values ($1, $2), ($1, $3)", [bot.id, mine, other]);
    await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [bot.id, other]);
    await onFromShare();
    const off = await turnOffPublicLink(deps, target);
    assert.deepEqual(off, { on: false, servers: 1, link: botPageUrl(publicUrl, bot.id, "public-link"),
      whatHappened: "mochi's link is off. The other server keeps mochi." });
    const before = await count("public_link_off");
    await assert.rejects(() => turnOffPublicLink(deps, { ...target, leaveServers: true }), removeFromShare);
    assert.equal(await count("public_link_off"), before);
    assert.ok(await directory.binding(bot.id, other));

    await onFromShare();
    const disabled = { ...deps, publicLinks: new PublicLinks({ ...deps, mode: "off" }) };
    const leave = () => once("turn_off_public_link", "off-and-leave", () => turnOffPublicLink(disabled, { ...target, leaveServers: true }));
    const left = await leave();
    assert.deepEqual(left, { on: false, servers: 0, link: botPageUrl(publicUrl, bot.id, "share"),
      whatHappened: "mochi's link is off, and mochi left the other server." });
    assert.equal(await directory.binding(bot.id, other), null);
    assert.ok(await directory.binding(bot.id, mine));
    assert.equal((await db.query("select 1 from bot_public_blocks where bot = $1", [bot.id])).rowCount, 0);
    await onFromShare();
    const writes = await count("public_link_off");
    assert.deepEqual(await leave(), left);
    assert.equal(await count("public_link_off"), writes);
    assert.equal((await publicLinks.view(bot.id)).on, true);
  });

  await t.test("turn-off names zero or several other servers", async () => {
    await onFromShare();
    assert.equal((await turnOffPublicLink(deps, { ...target, leaveServers: true })).whatHappened, "mochi's link is off.");
    for (const guild of ["100000000000000010", "100000000000000011", "100000000000000012"]) {
      await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot.id, guild]);
      await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [bot.id, guild]);
    }
    await onFromShare();
    assert.equal((await turnOffPublicLink(deps, target)).whatHappened, "mochi's link is off. The 3 other servers keep mochi.");
    await onFromShare();
    assert.equal((await turnOffPublicLink(deps, { ...target, leaveServers: true })).whatHappened, "mochi's link is off, and mochi left the 3 other servers.");
  });

  await t.test("a second turn-off waiting for the link lock cannot remove servers the first kept", async () => {
    const guild = "100000000000000003";
    await db.query("insert into discord_bindings (bot, guild) values ($1, $2)", [bot.id, guild]);
    await db.query("insert into bot_public_servers (bot, guild) values ($1, $2)", [bot.id, guild]);
    await onFromShare();
    const before = await count("public_link_off");
    const calls: ReturnType<typeof turnOffPublicLink>[] = [];
    await transaction(db, async sql => {
      await lockPublicBot(sql, bot.id);
      const { rows: [{ pid }] } = await sql.query("select pg_backend_pid() as pid");
      for (const [key, leaveServers] of [["race-keep", false], ["race-leave", true]] as const) {
        const call = once("turn_off_public_link", key, () => turnOffPublicLink(deps, { ...target, leaveServers }));
        void call.catch(() => {});
        calls.push(call);
        // Queue each approval at the actual lock while the saved switch is still on.
        const deadline = Date.now() + 10_000;
        let waiting = false;
        while (!waiting && Date.now() < deadline) {
          waiting = (await db.query(`select 1 from pg_stat_activity where $1 = any(pg_blocking_pids(pid))
            and query like 'select pg_advisory_xact_lock(hashtextextended%'`, [pid])).rowCount === calls.length;
          if (!waiting) await delay(20);
        }
        assert.ok(waiting, `${key} must reach the public-link lock`);
      }
    });
    const [kept, refused] = await Promise.allSettled(calls);
    assert.equal(kept.status, "fulfilled");
    assert.equal(kept.value.servers, 1);
    assert.equal(refused.status, "rejected");
    assert.equal(refused.reason.status, 409);
    assert.equal(refused.reason.code, alreadyOff.code);
    assert.equal(refused.reason.message, removeFromShare.message);
    assert.equal(await count("public_link_off"), before + 1);
    assert.equal((await publicLinks.view(bot.id)).on, false);
    assert.equal((await publicLinks.view(bot.id)).servers, 1);
    assert.ok(await directory.binding(bot.id, guild));
  });
});
