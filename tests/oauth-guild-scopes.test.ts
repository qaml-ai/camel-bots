import { test } from "node:test";
import assert from "node:assert/strict";
import { discordOwner } from "../server/auth-discord.ts";
import { newChallenge } from "../server/auth-oidc.ts";
import { discordEnrollmentProvider } from "../server/discord-enrollment.ts";
import { discordGuildAuthorizationProvider } from "../server/discord-guild-authorization.ts";

const origin = "https://bots.camelai.com",
  user = "1550000000000000001",
  selection = {
    guildId: "1550000000000000002",
    channelId: "1550000000000000003",
  };

for (const flow of ["guild", "enrollment"] as const)
  test(`${flow} OAuth accepts bounded expanded grants and ASCII spacing, rejects missing scopes and malformed grants before profile access`, async () => {
    let scope: unknown = "identify guilds";
    let bot = false;
    const calls: string[] = [];
    const request: typeof fetch = async (input, options) => {
      const url = String(input);
      calls.push(url);
      assert.equal(options?.redirect, "error");
      assert(options?.signal);
      if (url === "https://discord.com/api/oauth2/token")
        return Response.json({
          access_token: "synthetic-access",
          token_type: "Bearer",
          expires_in: 3600,
          scope,
        });
      if (url === "https://discord.com/api/v10/users/@me")
        return Response.json({ id: user, bot });
      assert.equal(
        url,
        "https://discord.com/api/v10/users/@me/guilds?limit=200",
      );
      return Response.json([
        { id: selection.guildId, owner: false, permissions: "32" },
      ]);
    };
    const options = {
        origin,
        clientId: "1550000000000000004",
        clientSecret: "synthetic-secret",
      },
      challenge = newChallenge(),
      callback = new URL(
        origin + "/api/auth/callback?code=synthetic&state=" + challenge.state,
      ),
      provider =
        flow === "guild"
          ? discordGuildAuthorizationProvider(options, request)
          : discordEnrollmentProvider(options, request),
      finish = () =>
        flow === "guild"
          ? (
              provider as ReturnType<typeof discordGuildAuthorizationProvider>
            ).finish(callback, challenge, selection.guildId, discordOwner(user))
          : (provider as ReturnType<typeof discordEnrollmentProvider>).finish(
              callback,
              challenge,
              selection,
              discordOwner(user),
            );
    for (scope of [
      "identify guilds",
      "guilds identify bot applications.commands",
      " identify  guilds bot applications.commands email ",
      "identify guilds" + " ".repeat(185),
    ]) {
      calls.length = 0;
      await finish();
      assert.deepEqual(calls, [
        "https://discord.com/api/oauth2/token",
        "https://discord.com/api/v10/users/@me",
        "https://discord.com/api/v10/users/@me/guilds?limit=200",
      ]);
    }
    for (scope of [
      undefined,
      null,
      1,
      "",
      " ",
      "identify bot",
      "guilds bot",
      "Identify guilds",
      "identify Guilds",
      "identify guilds\n",
      "identify\tguilds",
      "identify guilds\r",
      "identify guilds\0",
      'identify guilds "email"',
      "identify guilds \\email",
      "identify guilds café",
      "identify guilds" + " ".repeat(186),
    ]) {
      calls.length = 0;
      await assert.rejects(finish(), /could not be verified/);
      assert.deepEqual(calls, ["https://discord.com/api/oauth2/token"]);
    }
    scope = " identify  guilds bot applications.commands ";
    bot = true;
    await assert.rejects(finish(), /could not be verified/);
    bot = false;
    calls.length = 0;
    callback.searchParams.set("state", "forged-state");
    await assert.rejects(finish(), /could not be verified/);
    assert.deepEqual(calls, []);
  });
