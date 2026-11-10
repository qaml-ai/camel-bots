import { test, after } from "node:test";
import assert from "node:assert/strict";
import { BOT_PERMISSIONS, CHANNEL_PERMISSIONS, InstallExchangeError, SHARED_APP_PERMISSIONS, botPermissions, permissionNames, completeInstall, deleteInstallWebhook, grantUrl, installUrl, readInstallRedirect } from "../src/discord/install.ts";
import { FakeRest } from "./discord/fakes.ts";

const CLIENT = "500000000000000001";
const GUILD = "100000000000000001";
const STATE = "s".repeat(32);

test("the install URL asks for bot + applications.commands + identify (no webhook.incoming) and the minimal permissions", () => {
  const url = new URL(installUrl({ clientId: CLIENT, redirectUri: "https://bots.test/discord/installed", state: STATE }));
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  // No webhook.incoming: its "pick a channel for a webhook" read as adding a webhook. The channel is picked on our page.
  assert.equal(url.searchParams.get("scope"), "bot applications.commands identify");
  // identify still takes the code grant (so the client secret and the redirect).
  assert.equal(url.searchParams.get("response_type"), "code");
  // No server preselected unless one is given.
  assert.equal(url.searchParams.get("guild_id"), null);
  assert.equal(url.searchParams.get("integration_type"), "0");
  assert.equal(url.searchParams.get("state"), STATE);
  // VIEW_CHANNEL, SEND_MESSAGES, SEND_MESSAGES_IN_THREADS, EMBED_LINKS, READ_MESSAGE_HISTORY, ADD_REACTIONS.
  assert.equal(url.searchParams.get("permissions"), String((1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 14n) | (1n << 16n) | (1n << 6n)));
  assert.equal(BOT_PERMISSIONS, 274877992000n);
  const preselected = new URL(installUrl({ clientId: CLIENT, redirectUri: "https://bots.test/r", state: STATE, guildId: GUILD }));
  assert.equal(preselected.searchParams.get("guild_id"), GUILD);
  assert.equal(preselected.searchParams.get("disable_guild_select"), "true");
  // Only a suggestion: the user can pick another server.
  const suggested = new URL(installUrl({ clientId: CLIENT, redirectUri: "https://bots.test/r", state: STATE, guildId: GUILD, lockGuild: false }));
  assert.equal(suggested.searchParams.get("guild_id"), GUILD);
  assert.equal(suggested.searchParams.get("disable_guild_select"), null);
  assert.throws(() => installUrl({ clientId: CLIENT, redirectUri: "https://bots.test/r", state: "short" }), /unguessable/);
});

test("the redirect: guild and code on success; cancelled, forged-state and missing-guild redirects refused", () => {
  const ok = readInstallRedirect(`https://bots.test/r?code=abc&state=${STATE}&guild_id=${GUILD}&permissions=274877992000`, STATE);
  assert.deepEqual(ok, { ok: true, code: "abc", guildId: GUILD, permissions: 274877992000n });
  assert.deepEqual(readInstallRedirect(`https://bots.test/r?error=access_denied&state=${STATE}`, STATE), { ok: false, error: "The install was cancelled." });
  assert.equal(readInstallRedirect(`https://bots.test/r?code=abc&state=${"x".repeat(32)}&guild_id=${GUILD}`, STATE).ok, false);
  assert.equal(readInstallRedirect(`https://bots.test/r?code=abc&guild_id=${GUILD}`, STATE).ok, false);
  assert.equal(readInstallRedirect(`https://bots.test/r?code=abc&state=${STATE}&guild_id=nope`, STATE).ok, false);
});

const fake = await new FakeRest().start();
after(() => fake.stop());

test("completing the install trusts the token response's guild, not the URL's", async () => {
  fake.handler = (r) => {
    if (r.path === "/oauth2/token") {
      assert.equal(r.headers.authorization, `Basic ${Buffer.from(`${CLIENT}:secret`).toString("base64")}`);
      assert.match(String(r.body), /grant_type=authorization_code&code=abc/);
      return { body: { access_token: "at", token_type: "Bearer", guild: { id: GUILD, name: "Cafe", icon: "a".repeat(32), system_channel_id: "200000000000000007" } } };
    }
    if (r.path === "/users/@me") return { body: { id: "300000000000000001", username: "ana", global_name: "Ana" } };
    return undefined;
  };
  const base = { clientId: CLIENT, clientSecret: "secret", redirectUri: "https://bots.test/r", code: "abc", apiBase: fake.url };
  // The server as the token response has it: its name and picture (to show which one it was), and its system channel
  // (a channel to suggest).
  assert.deepEqual(await completeInstall({ ...base, guildId: GUILD }), {
    guildId: GUILD, guildName: "Cafe", permissions: null, installer: { id: "300000000000000001", name: "Ana" }, legacyWebhook: null,
    guild: { id: GUILD, name: "Cafe", iconUrl: `https://cdn.discordapp.com/icons/${GUILD}/${"a".repeat(32)}.png`, systemChannelId: "200000000000000007" },
  });
  await assert.rejects(completeInstall({ ...base, guildId: "100000000000000002" }), /doesn't match/);

  // A link made before webhook.incoming was dropped: the webhook Discord made names the channel picked, in that guild.
  // One that doesn't (another guild's, no channel) is left out: the channel is picked on the bot's page then.
  let webhook: Record<string, string> = { id: "700000000000000001", token: "wt", channel_id: "200000000000000001", guild_id: GUILD };
  fake.handler = (r) => {
    if (r.path === "/oauth2/token") return { body: { access_token: "at", guild: { id: GUILD, name: "Cafe", icon: "not a hash" }, webhook } };
    if (r.path === "/users/@me") return { body: { id: "300000000000000001", username: "ana" } };
    return undefined;
  };
  const legacy = await completeInstall({ ...base, guildId: GUILD });
  assert.deepEqual(legacy.legacyWebhook, { channelId: "200000000000000001", webhook: { id: "700000000000000001", token: "wt" } });
  assert.deepEqual(legacy.guild, { id: GUILD, name: "Cafe", iconUrl: null, systemChannelId: null });
  webhook = { ...webhook, guild_id: "100000000000000002" };
  assert.equal((await completeInstall({ ...base, guildId: GUILD })).legacyWebhook, null);
  webhook = { id: "700000000000000001", token: "wt" };
  assert.equal((await completeInstall({ ...base, guildId: GUILD })).legacyWebhook, null);

  fake.handler = () => ({ status: 400, body: { error: "invalid_grant" } });
  // Discord's error code comes along (never a secret); a used or expired code says to start again.
  await assert.rejects(completeInstall({ ...base, guildId: GUILD }), (error: InstallExchangeError) => error instanceof InstallExchangeError && error.status === 400 && error.code === "invalid_grant" && /Start again/.test(error.message));
  fake.handler = () => ({ status: 401, body: { error: "invalid_client" } });
  await assert.rejects(completeInstall({ ...base, guildId: GUILD }), /refused the install code \(401: invalid_client\)/);
});

test("a legacy link's install webhook is deleted with its own token (no bot token); one already gone is fine", async () => {
  fake.handler = (r) => (r.method === "DELETE" && r.path === "/webhooks/700000000000000001/w%2Ft" ? { status: 204 } : r.method === "DELETE" ? { status: 404, body: { code: 10015 } } : undefined);
  await deleteInstallWebhook({ id: "700000000000000001", token: "w/t" }, { apiBase: fake.url });
  const deleted = fake.find("DELETE", "/webhooks/700000000000000001/w%2Ft");
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0]!.headers.authorization, undefined);
  await deleteInstallWebhook({ id: "700000000000000002", token: "x" }, { apiBase: fake.url });
  fake.handler = () => ({ status: 500, body: {} });
  await assert.rejects(deleteInstallWebhook({ id: "700000000000000003", token: "x" }, { apiBase: fake.url }), /didn't delete/);
});

test("a bot asks for what it uses: the basic permissions, and with `channels` what makes and manages channels and threads", () => {
  assert.equal(botPermissions(null), BOT_PERMISSIONS);
  assert.equal(botPermissions({ history: true } as { channels?: boolean }), BOT_PERMISSIONS);
  const channels = botPermissions({ channels: true });
  assert.equal(channels, BOT_PERMISSIONS | CHANNEL_PERMISSIONS);
  // Manage Channels, Manage Threads, Create Public and Private Threads; never Administrator, Manage Server or Manage Roles.
  for (const bit of [4n, 34n, 35n, 36n]) assert.ok(channels & (1n << bit), `bit ${bit}`);
  for (const bit of [3n, 5n, 28n]) assert.equal(channels & (1n << bit), 0n);
  const url = new URL(grantUrl("500000000000000001", "100000000000000001", channels));
  assert.deepEqual([url.searchParams.get("permissions"), url.searchParams.get("guild_id"), url.searchParams.get("disable_guild_select"), url.searchParams.get("scope")],
    [String(channels), "100000000000000001", "true", "bot applications.commands"]);
  assert.equal(new URL(installUrl({ clientId: "500000000000000001", redirectUri: "https://x.test/cb", state: "s".repeat(16), permissions: channels })).searchParams.get("permissions"), String(channels));
});

test("on the shared app a bot also asks for Change Nickname and Manage Webhooks (its look in Discord), and messages name them when missing", () => {
  assert.equal(SHARED_APP_PERMISSIONS, (1n << 26n) | (1n << 29n));
  assert.equal(botPermissions(null, { sharedApp: true }), BOT_PERMISSIONS | SHARED_APP_PERMISSIONS);
  assert.equal(botPermissions({ channels: true }, { sharedApp: true }), BOT_PERMISSIONS | SHARED_APP_PERMISSIONS | CHANNEL_PERMISSIONS);
  // Under its own app, its look is the app's own: no nickname needed.
  assert.equal(botPermissions(null, { sharedApp: false }) & SHARED_APP_PERMISSIONS, 0n);
  assert.deepEqual(permissionNames(SHARED_APP_PERMISSIONS | CHANNEL_PERMISSIONS), ["Manage Channels", "Manage Threads", "Create Public Threads", "Create Private Threads", "Change Nickname", "Manage Webhooks"]);
});


test("install consent comes from this app's managed role in the token response", async () => {
  let roles = [
    { managed: false, tags: { bot_id: CLIENT }, permissions: "8" },
    { managed: true, tags: { bot_id: "another-app" }, permissions: "8" },
    { managed: true, tags: { bot_id: CLIENT }, permissions: "1024" },
  ];
  fake.handler = req => req.path === "/oauth2/token" ? { body: { guild: { id: GUILD, roles } } } : undefined;
  const options = { clientId: CLIENT, clientSecret: "secret", redirectUri: "https://bots.test/r", code: "abc", apiBase: fake.url, guildId: GUILD };
  assert.equal((await completeInstall(options)).permissions, 1024n);
  roles = roles.slice(0, 2);
  assert.equal((await completeInstall(options)).permissions, null);
});
