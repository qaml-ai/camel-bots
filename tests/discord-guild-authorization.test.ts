import { test } from "node:test";
import assert from "node:assert/strict";
import { discordOwner } from "../server/auth-discord.ts";
import { discordGuildAuthorizationProvider } from "../server/discord-guild-authorization.ts";
import { newChallenge } from "../server/auth-oidc.ts";
const origin = "https://bots.camelai.com",
  user = "1550000000000000001",
  guild = "1550000000000000002",
  secret = "synthetic-oauth-private-secret",
  access = "synthetic-oauth-private-access";
function fixture() {
  let userId = user,
    permissions = "32",
    scopes = "identify guilds",
    redirect = false;
  const requests: { url: string; options: RequestInit }[] = [];
  const provider = discordGuildAuthorizationProvider(
    { origin, clientId: "1550000000000000003", clientSecret: secret },
    async (input, options) => {
      const url = String(input);
      requests.push({ url, options: options! });
      if (redirect) return new Response(null, { status: 302 });
      const payload = url.endsWith("/token")
        ? {
            access_token: access,
            token_type: "Bearer",
            expires_in: 900,
            scope: scopes,
          }
        : url.endsWith("users/@me")
          ? { id: userId }
          : [{ id: guild, owner: false, permissions }];
      return new Response(JSON.stringify(payload), {
        headers: { "Content-Type": "application/json" },
      });
    },
  );
  return {
    provider,
    requests,
    setUser: (value: string) => {
      userId = value;
    },
    setPermissions: (value: string) => {
      permissions = value;
    },
    setScopes: (value: string) => {
      scopes = value;
    },
    redirect: () => {
      redirect = true;
    },
  };
}
test("human guild OAuth requests only explicitly configured identify/guilds and returns bounded nonsecret authority", async () => {
  const f = fixture(),
    challenge = newChallenge(),
    owner = discordOwner(user);
  const start = new URL(await f.provider.begin(challenge));
  assert.equal(start.origin, "https://discord.com");
  assert.equal(start.searchParams.get("scope"), "identify guilds");
  assert.equal(start.searchParams.get("permissions"), null);
  assert.equal(start.searchParams.get("guild_id"), null);
  assert.equal(start.searchParams.get("client_secret"), null);
  const before = Date.now();
  const result = await f.provider.finish(
    new URL(
      origin +
        "/api/auth/callback?state=" +
        challenge.state +
        "&code=synthetic-code",
    ),
    challenge,
    guild,
    owner,
  );
  assert(result.expiresAt > before && result.expiresAt <= Date.now() + 300000);
  assert.deepEqual(Object.keys(result), ["expiresAt"]);
  assert(!JSON.stringify(result).includes(access));
  assert.equal(f.requests.length, 3);
  for (const request of f.requests) {
    assert.equal(request.options.redirect, "error");
    assert(request.options.signal);
  }
});
test("human guild OAuth rejects changed account, missing ManageGuild or required scope, callback replay hints and redirects without credential diagnostics", async () => {
  const challenge = newChallenge(),
    callback = new URL(
      origin +
        "/api/auth/callback?state=" +
        challenge.state +
        "&code=synthetic-code",
    ),
    owner = discordOwner(user);
  for (const modify of [
    (f: ReturnType<typeof fixture>) => f.setUser("1550000000000000004"),
    (f: ReturnType<typeof fixture>) => f.setPermissions("2048"),
    (f: ReturnType<typeof fixture>) => f.setScopes("identify bot"),
    (f: ReturnType<typeof fixture>) => f.redirect(),
  ]) {
    const f = fixture();
    f.setScopes(" identify  guilds bot applications.commands ");
    modify(f);
    await assert.rejects(
      f.provider.finish(callback, challenge, guild, owner),
      (error: Error) => {
        assert(!error.message.includes(access));
        assert(!error.message.includes(secret));
        return /could not be verified/.test(error.message);
      },
    );
  }
  const f = fixture();
  await assert.rejects(
    f.provider.finish(
      new URL(callback + "&state=extra"),
      challenge,
      guild,
      owner,
    ),
  );
  assert.equal(f.requests.length, 0);
});
