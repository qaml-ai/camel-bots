import { test } from "node:test";
import assert from "node:assert/strict";
import { discordOwner } from "../server/auth-discord.ts";
import {
  discordByobProvider,
  byobInstallUrl,
} from "../server/byob-provider.ts";
const userId = "1550000000000000001",
  appId = "1550000000000000002",
  botId = "1550000000000000003",
  guildId = "1550000000000000004",
  channelId = "1550000000000000005",
  teamId = "1550000000000000006",
  roleId = "1550000000000000007",
  token = "synthetic-private-provider-token";
function fixture() {
  let app: any = {
      id: appId,
      name: "My app",
      bot: { id: botId },
      owner: { id: userId },
      team: null,
      bot_require_code_grant: false,
      integration_types_config: { "0": {} },
    },
    user: any = {
      id: botId,
      bot: true,
      username: "My bot",
      avatar: "a_" + "a".repeat(32),
    },
    guild: any = {
      id: guildId,
      owner_id: userId,
      roles: [
        { id: guildId, permissions: "3072" },
        { id: roleId, permissions: "0" },
      ],
    },
    member: any = { user: { id: botId }, roles: [roleId] },
    channel: any = {
      id: channelId,
      guild_id: guildId,
      type: 0,
      permission_overwrites: [],
    };
  let fault: string | undefined,
    code = 200;
  const calls: string[] = [];
  const request: typeof fetch = async (input, options) => {
    const url = String(input);
    calls.push(url);
    assert(!url.includes(token));
    assert.equal(options?.method, "GET");
    assert.equal(options?.redirect, "error");
    assert(options?.signal);
    assert.equal(
      (options?.headers as Record<string, string>).Authorization,
      "Bot " + token,
    );
    if (fault === "network")
      throw Error("Private provider diagnostic " + token);
    const path = new URL(url).pathname;
    if (fault === path)
      return Response.json({ error: token }, { status: code });
    const responses: Record<string, unknown> = {
      "/api/v10/applications/@me": app,
      "/api/v10/users/@me": user,
      ["/api/v10/guilds/" + guildId]: guild,
      [`/api/v10/guilds/${guildId}/members/${botId}`]: member,
      ["/api/v10/channels/" + channelId]: channel,
    };
    assert(path in responses);
    return Response.json(responses[path]);
  };
  const provider = discordByobProvider(request);
  return {
    provider,
    calls,
    app,
    user,
    guild,
    member,
    channel,
    setFault: (path: string, status = 401) => {
      fault = path;
      code = status;
    },
    verify: () => provider.verify(token, appId, discordOwner(userId)),
    readiness: () =>
      provider.installation(
        token,
        appId,
        botId,
        discordOwner(userId),
        guildId,
        channelId,
      ),
  };
}
test("BYOB authenticates actual application/bot/account and derives bounded provider brand", async () => {
  const f = fixture(),
    verified = await f.verify();
  assert.equal(verified.applicationId, appId);
  assert.equal(verified.botUserId, botId);
  assert.equal(verified.brand.displayName, "My bot");
  assert.equal(
    verified.brand.avatarUrl,
    `https://cdn.discordapp.com/avatars/${botId}/a_${"a".repeat(32)}.png?size=128`,
  );
  assert.equal(f.calls.length, 2);
  await assert.rejects(
    f.provider.verify(token, "1550000000000000009", discordOwner(userId)),
    /could not be verified/,
  );
  f.app.bot.id = "1550000000000000009";
  await assert.rejects(f.verify());
  f.app.bot.id = botId;
  f.user.bot = false;
  await assert.rejects(f.verify());
  f.user.bot = true;
  await assert.rejects(
    f.provider.verify(token, appId, discordOwner("1550000000000000009")),
  );
  f.app.name = token;
  await assert.rejects(f.verify(), (error) => !String(error).includes(token));
});
test("BYOB accepts active team owner/admin/developer, rejects invites and read-only membership", async () => {
  const f = fixture();
  delete f.app.owner;
  f.app.team = {
    id: teamId,
    owner_user_id: "1550000000000000009",
    members: [
      {
        team_id: teamId,
        membership_state: 2,
        user: { id: userId },
        role: "developer",
      },
    ],
  };
  await f.verify();
  f.app.team.members[0].role = "admin";
  await f.verify();
  f.app.team.members[0].role = "read_only";
  await assert.rejects(f.verify());
  f.app.team.members[0].role = "developer";
  f.app.team.members[0].membership_state = 1;
  await assert.rejects(f.verify());
  f.app.team.owner_user_id = userId;
  await f.verify();
});
test("Discord channel overrides and bot installation are verified independently of client IDs", async () => {
  const f = fixture();
  assert.equal((await f.readiness()).status, "ready");
  f.channel.permission_overwrites = [
    { id: guildId, type: 0, allow: "0", deny: "1024" },
  ];
  assert.equal((await f.readiness()).status, "needs-permissions");
  f.channel.permission_overwrites.push({
    id: roleId,
    type: 0,
    allow: "1024",
    deny: "0",
  });
  assert.equal((await f.readiness()).status, "ready");
  f.channel.permission_overwrites.push({
    id: botId,
    type: 1,
    allow: "0",
    deny: "2048",
  });
  assert.equal((await f.readiness()).status, "needs-permissions");
  f.guild.roles[1].permissions = "8";
  assert.equal((await f.readiness()).status, "ready");
  f.channel.guild_id = "1550000000000000009";
  assert.equal((await f.readiness()).status, "unavailable");
  f.channel.guild_id = guildId;
  f.setFault("/api/v10/guilds/" + guildId, 404);
  assert.equal((await f.readiness()).status, "needs-install");
});
test("revocation and ownership transfer cannot retain readiness; provider errors never reflect raw tokens", async () => {
  const f = fixture();
  f.setFault("/api/v10/applications/@me", 401);
  assert.equal((await f.readiness()).status, "revoked");
  await assert.rejects(f.verify(), (error) => {
    assert(!String(error).includes(token));
    return true;
  });
  const g = fixture();
  g.app.owner.id = "1550000000000000009";
  assert.equal((await g.readiness()).status, "revoked");
  g.setFault("network");
  assert.equal((await g.readiness()).status, "unavailable");
});
test("install links use verified application and selected server with bounded permissions", () => {
  const url = new URL(byobInstallUrl(appId, guildId));
  assert.equal(url.origin, "https://discord.com");
  assert.equal(url.searchParams.get("client_id"), appId);
  assert.equal(url.searchParams.get("guild_id"), guildId);
  assert.equal(url.searchParams.get("permissions"), "3072");
  assert.equal(url.searchParams.get("integration_type"), "0");
  assert(!url.href.includes(token));
  assert.throws(() => byobInstallUrl("https://attacker.invalid", guildId));
});
