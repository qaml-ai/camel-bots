import { test, after } from "node:test";
import assert from "node:assert/strict";
import { BOT_PERMISSIONS, completeInstall, installUrl, readInstallRedirect } from "../src/discord/install.ts";
import { FakeRest } from "./discord/fakes.ts";

const CLIENT = "500000000000000001";
const GUILD = "100000000000000001";
const STATE = "s".repeat(32);

test("the install URL asks for bot + applications.commands + identify and the minimal permissions", () => {
  const url = new URL(installUrl({ clientId: CLIENT, redirectUri: "https://bots.test/discord/installed", state: STATE }));
  assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
  assert.equal(url.searchParams.get("scope"), "bot applications.commands identify");
  assert.equal(url.searchParams.get("response_type"), "code");
  assert.equal(url.searchParams.get("integration_type"), "0");
  assert.equal(url.searchParams.get("state"), STATE);
  // VIEW_CHANNEL, SEND_MESSAGES, SEND_MESSAGES_IN_THREADS, EMBED_LINKS, READ_MESSAGE_HISTORY, ADD_REACTIONS.
  assert.equal(url.searchParams.get("permissions"), String((1n << 10n) | (1n << 11n) | (1n << 38n) | (1n << 14n) | (1n << 16n) | (1n << 6n)));
  assert.equal(BOT_PERMISSIONS, 274877992000n);
  const preselected = new URL(installUrl({ clientId: CLIENT, redirectUri: "https://bots.test/r", state: STATE, guildId: GUILD }));
  assert.equal(preselected.searchParams.get("guild_id"), GUILD);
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
      return { body: { access_token: "at", token_type: "Bearer", guild: { id: GUILD, name: "Cafe" } } };
    }
    if (r.path === "/users/@me") return { body: { id: "300000000000000001", username: "ana", global_name: "Ana" } };
    return undefined;
  };
  const base = { clientId: CLIENT, clientSecret: "secret", redirectUri: "https://bots.test/r", code: "abc", apiBase: fake.url };
  assert.deepEqual(await completeInstall({ ...base, guildId: GUILD }), { guildId: GUILD, guildName: "Cafe", installer: { id: "300000000000000001", name: "Ana" } });
  await assert.rejects(completeInstall({ ...base, guildId: "100000000000000002" }), /doesn't match/);

  fake.handler = () => ({ status: 400, body: { error: "invalid_grant" } });
  await assert.rejects(completeInstall({ ...base, guildId: GUILD }), /refused the install code \(400\)/);
});
