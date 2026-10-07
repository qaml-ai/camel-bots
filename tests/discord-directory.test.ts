import { test } from "node:test";
import assert from "node:assert/strict";
import Fastify from "fastify";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "../server/store.ts";
import { registerDiscordDirectory } from "../server/discord-directory.ts";
import { readDiscordDirectory } from "../runner/discord-identity-runtime.ts";
import { discordGuildAuthorizationProvider } from "../server/discord-guild-authorization.ts";
import { discordOwner } from "../server/auth-discord.ts";
import { newChallenge } from "../server/auth-oidc.ts";
import { ChannelType, type Client } from "discord.js";
const guild = "1550000000000000100",
  channel = "1550000000000000200",
  user = "1550000000000000001",
  owner = discordOwner(user),
  origin = "https://bots.camelai.com";
function deferred<T>() {
  let resolve!: (v: T) => void;
  return {
    promise: new Promise<T>((r) => {
      resolve = r;
    }),
    resolve,
  };
}
async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "discord-directory-")),
    store = new Store(join(root, "control.sqlite")),
    bot = store.create(owner, "Directory"),
    other = store.create("another-owner", "Other");
  let live = true,
    sessionId = "a".repeat(64),
    now = Date.now(),
    calls = 0,
    blocked: ReturnType<typeof deferred<unknown>> | undefined;
  const app = Fastify();
  const directory = registerDiscordDirectory(app, {
    store,
    origin,
    now: () => now,
    authorize(req, mutation) {
      if (!live) throw Object.assign(Error("Signed out"), { statusCode: 401 });
      if (mutation && req.headers["x-csrf-token"] !== "csrf")
        throw Object.assign(Error("CSRF"), { statusCode: 403 });
      return { owner, sessionId };
    },
    provider: {
      begin: async (c) =>
        origin.replace("bots.camelai.com", "discord.com") +
        "/oauth2/authorize?" +
        new URLSearchParams({
          scope: "identify guilds",
          state: c.state,
          redirect_uri: origin + "/api/auth/callback",
        }),
      finish: async () => ({ expiresAt: now + 300000 }),
      discover: async () => ({
        servers: [{ id: guild, name: "Test server" }],
        expiresAt: now + 300000,
      }),
    },
    enrollmentProvider: {
      begin: async (c, selection) =>
        "https://discord.com/oauth2/authorize?" +
        new URLSearchParams({
          scope: "identify guilds bot",
          permissions: "3072",
          guild_id: selection.guildId,
          disable_guild_select: "true",
          state: c.state,
          redirect_uri: origin + "/api/auth/callback",
        }),
      finish: async (_url, _challenge, selection, verifiedOwner) => {
        assert.equal(selection.guildId, guild);
        assert.equal(verifiedOwner, owner);
      },
    },
    endpoint: {
      call: async () => {
        calls++;
        return blocked ? blocked.promise : [{ id: channel, name: "general" }];
      },
    },
  });
  async function authorize() {
    await directory.finish({ url: "/api/auth/callback" } as any, {
      purpose: "discord-directory",
      projectId: bot.id,
      owner,
      sessionId,
      challenge: newChallenge(),
    });
  }
  return {
    app,
    store,
    bot,
    other,
    directory,
    authorize,
    path: "/api/bots/" + bot.id + "/discord-directory",
    get calls() {
      return calls;
    },
    changeSession() {
      sessionId = "b".repeat(64);
    },
    logout() {
      live = false;
    },
    expire() {
      now += 300001;
    },
    block() {
      blocked = deferred<unknown>();
      return blocked;
    },
    async close() {
      await app.close();
      store.db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("directory scopes names to session/project and rejects unauthorized guilds, expired proofs, CSRF and other owners", async () => {
  const f = await fixture();
  try {
    assert.equal(
      (await f.app.inject(f.path)).json().authorizationRequired,
      true,
    );
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: f.path + "/authorize",
          payload: {},
        })
      ).statusCode,
      403,
    );
    const start = await f.app.inject({
      method: "POST",
      url: f.path + "/authorize",
      headers: { "x-csrf-token": "csrf" },
      payload: {},
    });
    assert.equal(start.statusCode, 200);
    assert.match(
      String(start.headers["set-cookie"]),
      /HttpOnly; Secure; SameSite=Lax/,
    );
    await f.authorize();
    assert.deepEqual((await f.app.inject(f.path)).json().servers, [
      { id: guild, name: "Test server" },
    ]);
    assert.equal(
      (await f.app.inject(f.path + "/1550000000000000101/channels")).statusCode,
      403,
    );
    assert.equal(f.calls, 0);
    const channels = await f.app.inject(f.path + "/" + guild + "/channels");
    assert.equal(channels.statusCode, 200);
    assert.deepEqual(channels.json(), {
      channels: [{ id: channel, name: "general" }],
    });
    assert.equal(
      (await f.app.inject("/api/bots/" + f.other.id + "/discord-directory"))
        .statusCode,
      404,
    );
    f.changeSession();
    assert.equal(
      (await f.app.inject(f.path)).json().authorizationRequired,
      true,
    );
    assert.equal(
      (await f.app.inject(f.path + "/" + guild + "/channels")).statusCode,
      409,
    );
    await f.authorize();
    f.expire();
    assert.equal(
      (await f.app.inject(f.path + "/" + guild + "/channels")).statusCode,
      409,
    );
  } finally {
    await f.close();
  }
});
test("directory discards late channel results after logout and project deletion", async () => {
  for (const cancel of ["logout", "delete"]) {
    const f = await fixture();
    try {
      await f.authorize();
      const gate = f.block();
      const request = f.app.inject(f.path + "/" + guild + "/channels");
      while (!f.calls) await new Promise((r) => setTimeout(r, 1));
      if (cancel === "logout") f.logout();
      else f.store.db.prepare("DELETE FROM bots WHERE id=?").run(f.bot.id);
      gate.resolve([{ id: channel, name: "private-name" }]);
      const result = await request;
      assert.notEqual(result.statusCode, 200);
      assert(!result.body.includes("private-name"));
    } finally {
      await f.close();
    }
  }
});
test("trusted bot directory excludes voice/hidden/unwritable channels and fences generation changes after fetch", async () => {
  const identity = {
    identityId: "00000000-0000-4000-8000-000000000001",
    kind: "managed" as const,
    applicationId: guild,
    botUserId: guild,
    credentialGeneration: 1,
  };
  let ready = true,
    fetches = 0;
  const guildValue = {
    id: guild,
    members: { fetchMe: async () => ({ id: guild }) },
    channels: {
      fetch: async () =>
        new Map([
          [
            channel,
            {
              id: channel,
              name: "general",
              type: ChannelType.GuildText,
              guildId: guild,
              permissionsFor: () => ({ bitfield: 3072n }),
            },
          ],
          [
            "voice",
            {
              id: channel,
              name: "voice",
              type: ChannelType.GuildVoice,
              guildId: guild,
              permissionsFor: () => ({ bitfield: 3072n }),
            },
          ],
          [
            "hidden",
            {
              id: channel,
              name: "hidden",
              type: ChannelType.GuildText,
              guildId: guild,
              permissionsFor: () => ({ bitfield: 2048n }),
            },
          ],
        ]),
    },
  };
  const client = {
    isReady: () => true,
    application: { id: guild },
    user: { id: guild },
    guilds: {
      fetch: async () => {
        fetches++;
        return guildValue;
      },
    },
  } as unknown as Client;
  assert.deepEqual(
    await readDiscordDirectory(client, identity, guild, () => ready),
    [{ id: channel, name: "general" }],
  );
  ready = false;
  await assert.rejects(
    readDiscordDirectory(client, identity, guild, () => ready),
  );
  assert.equal(fetches, 1);
  ready = true;
  client.guilds.fetch = (async () => {
    ready = false;
    return guildValue;
  }) as any;
  await assert.rejects(
    readDiscordDirectory(client, identity, guild, () => ready),
  );
});
test("OAuth discovery returns only administered servers and no grant or other profile fields", async () => {
  const challenge = newChallenge();
  let step = 0;
  const provider = discordGuildAuthorizationProvider(
    { clientId: guild, clientSecret: "synthetic-private-secret", origin },
    async () => {
      const data =
        ++step === 1
          ? {
              access_token: "synthetic-private-access",
              token_type: "Bearer",
              expires_in: 900,
              scope: "identify guilds",
            }
          : step === 2
            ? { id: user, username: "not-returned" }
            : [
                { id: guild, name: "Allowed", owner: false, permissions: "32" },
                {
                  id: "1550000000000000101",
                  name: "Hidden",
                  owner: false,
                  permissions: "0",
                },
              ];
      return new Response(JSON.stringify(data), {
        headers: { "Content-Type": "application/json" },
      });
    },
  );
  const result = await provider.discover!(
    new URL(
      origin +
        "/api/auth/callback?state=" +
        challenge.state +
        "&code=synthetic-code",
    ),
    challenge,
    owner,
  );
  assert.deepEqual(result.servers, [{ id: guild, name: "Allowed" }]);
  assert(!JSON.stringify(result).includes("synthetic-private"));
  assert(!JSON.stringify(result).includes("Hidden"));
  assert(result.expiresAt <= Date.now() + 300000);
});

test("root directory works before enrollment without admitting a tenant and denies tombstones, stale generation and expired authority", async () => {
  const { trustedPlatformFixture, trustedDiscordClients } =
    await import("./helpers/trusted-discord-runtime.ts");
  const { randomUUID } = await import("node:crypto");
  const { GatewayIntentBits } = await import("discord.js");
  const sdk = trustedDiscordClients(),
    identity = {
      identityId: randomUUID(),
      kind: "managed" as const,
      applicationId: guild,
      botUserId: guild,
      status: "ready" as const,
      credentialGeneration: 1,
    };
  const client = sdk.factory(
    { intents: [GatewayIntentBits.Guilds] },
    identity,
    new AbortController().signal,
  );
  await client.login("synthetic-directory-token");
  let current = { ...identity };
  const f = await trustedPlatformFixture({
    configure: () => ({
      reservedApplicationIds: [guild],
      attachManagedGateway: false,
      managed: {
        client,
        startupIdentity: identity,
        currentIdentity: () => current,
        available: () => true,
      },
    }),
  });
  const preEnrollment = { ...f.scope, projectId: randomUUID() },
    payload = {
      guildId: "1556799757756661770",
      expiresAt: Date.now() + 200000,
      managed: true,
    };
  try {
    const result = await f.endpoint.call({
      method: "directory.channels",
      scope: preEnrollment,
      payload,
    });
    assert.deepEqual(result, [{ id: "1556799758314635327", name: "general" }]);
    assert.equal(f.broker.capabilityProjectActive(preEnrollment), false);
    await assert.rejects(
      f.endpoint.call({
        method: "directory.channels",
        scope: preEnrollment,
        payload: { ...payload, expiresAt: Date.now() - 1 },
      }),
    );
    await f.broker.archive(preEnrollment.ownerId, preEnrollment.projectId);
    const before = sdk.clients[0].permissionReads;
    await assert.rejects(
      f.endpoint.call({
        method: "directory.channels",
        scope: preEnrollment,
        payload,
      }),
    );
    assert.equal(sdk.clients[0].permissionReads, before);
    current = { ...identity, credentialGeneration: 2 };
    await assert.rejects(
      f.endpoint.call({
        method: "directory.channels",
        scope: f.scope,
        payload,
      }),
    );
    assert.equal(sdk.clients[0].permissionReads, before);
  } finally {
    await f.close();
    await client.destroy();
  }
});

test("app discovery callback binds original session, consumes challenge once and preserves existing connection", async () => {
  const { createApp } = await import("../server/app.ts");
  const { randomBytes } = await import("node:crypto");
  const root = mkdtempSync(join(tmpdir(), "discord-directory-app-"));
  const instance = await createApp({
    fixture: true,
    publicAccess: true,
    publicOrigin: origin,
    dataPath: join(root, "control.sqlite"),
    identityProvider: {
      kind: "discord",
      begin: async () => "",
      finish: async () => owner,
    },
    discordRemote: {
      endpoint: {
        call: async (input) =>
          input.method === "features"
            ? {
                byob: false,
                bindings: true,
                managedIdentity: true,
                commands: false,
              }
            : [],
      },
      guildAuthorizationProvider: {
        begin: async (c) =>
          "https://discord.com/oauth2/authorize?" +
          new URLSearchParams({
            scope: "identify guilds",
            redirect_uri: origin + "/api/auth/callback",
            state: c.state,
          }),
        finish: async () => ({ expiresAt: Date.now() + 300000 }),
        discover: async () => ({
          servers: [{ id: guild, name: "Test server" }],
          expiresAt: Date.now() + 300000,
        }),
      },
    },
  });
  try {
    const sid = randomBytes(32).toString("hex"),
      csrf = "csrf",
      cookie = "__Host-session=" + sid,
      bot = instance.store.create(owner, "Directory callback");
    bot.connector = {
      kind: "managed",
      secretReady: true,
      guildId: guild,
      channelId: channel,
    };
    instance.store.save(bot);
    instance.store.db
      .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
      .run(sid, owner, csrf, Date.now() + 600000);
    const start = await instance.app.inject({
      method: "POST",
      url: "/api/bots/" + bot.id + "/discord-directory/authorize",
      headers: { cookie, origin, "x-csrf-token": csrf },
      payload: {},
    });
    assert.equal(start.statusCode, 200);
    const state = new URL(start.json().url).searchParams.get("state"),
      challenge = String(start.headers["set-cookie"]).split(";")[0],
      callback = "/api/auth/callback?state=" + state + "&code=synthetic-code";
    const result = await instance.app.inject({
      url: callback,
      headers: { cookie: cookie + "; " + challenge },
    });
    assert.equal(result.statusCode, 302);
    assert.equal(result.headers.location, "/?connected=" + bot.id);
    assert.equal(
      (
        await instance.app.inject({
          url: callback,
          headers: { cookie: cookie + "; " + challenge },
        })
      ).statusCode,
      401,
    );
    const listing = await instance.app.inject({
      url: "/api/bots/" + bot.id + "/discord-directory",
      headers: { cookie },
    });
    assert.deepEqual(listing.json().servers, [
      { id: guild, name: "Test server" },
    ]);
    assert.equal(instance.store.get(bot.id, owner).connector.secretReady, true);
    assert.equal(
      Number(
        instance.store.db
          .prepare("SELECT count(*) n FROM model_reservations")
          .get()!.n,
      ),
      0,
    );
  } finally {
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("picker bot installation is bound to an authorized server, needs CSRF and never enrolls or deploys a project", async () => {
  const f = await fixture();
  try {
    await f.authorize();
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: f.path + "/install",
          payload: { guildId: guild },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.app.inject({
          method: "POST",
          url: f.path + "/install",
          headers: { "x-csrf-token": "csrf" },
          payload: { guildId: "1550000000000000101" },
        })
      ).statusCode,
      403,
    );
    const start = await f.app.inject({
      method: "POST",
      url: f.path + "/install",
      headers: { "x-csrf-token": "csrf" },
      payload: { guildId: guild },
    });
    assert.equal(start.statusCode, 200);
    const url = new URL(start.json().url);
    assert.equal(url.searchParams.get("permissions"), "3072");
    assert.equal(url.searchParams.get("scope"), "identify guilds bot");
    assert.equal(url.searchParams.get("guild_id"), guild);
    await f.directory.finish({ url: "/api/auth/callback" } as any, {
      purpose: "discord-directory-install",
      guildId: guild,
      projectId: f.bot.id,
      owner,
      sessionId: "a".repeat(64),
      challenge: newChallenge(),
    });
    assert.equal(f.store.get(f.bot.id, owner).connector.secretReady, false);
    assert.equal(f.store.get(f.bot.id, owner).versions.length, 0);
    assert.equal(f.calls, 0);
  } finally {
    await f.close();
  }
});
