import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Client,
  ClientUser,
  Collection,
  Events,
  ChannelType,
} from "discord.js";
import { Broker } from "../runner/broker.ts";
import { DiscordPlatformRuntime } from "../runner/discord-platform-runtime.ts";
import { listenControl } from "../runner/control.ts";
import { createApp } from "../server/app.ts";
import { Store } from "../server/store.ts";
import { EncryptedSqliteSecretBackend } from "../server/byob-vault.ts";
import { RestrictedDiscordPlatformClient } from "../server/discord-platform-rpc.ts";
import { discordOwner } from "../server/auth-discord.ts";
import { discordGuildAuthorizationProvider } from "../server/discord-guild-authorization.ts";
import { HostingProvider } from "../server/hosting.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { starter, digest, type Version } from "../server/domain.ts";
import { GvisorExecutor, type Executor } from "../runner/gvisor.ts";
const origin = "https://bots.camelai.com",
  userId = "1550000000000000001",
  owner = discordOwner(userId),
  applicationId = "1550000000000000002",
  botUserId = "1550000000000000003",
  guildId = "1550000000000000004",
  channelId = "1550000000000000005",
  token = "synthetic-private-remote-token",
  oauthAccess = "synthetic-private-human-grant";
function deferred() {
  let release!: () => void;
  return {
    wait: new Promise<void>((resolve) => {
      release = resolve;
    }),
    release: () => release(),
  };
}
async function fixture(
  commandsAllowed = false,
  approval?: { managed: boolean; byob: boolean; commands: boolean },
) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "discord-root-web-"))),
    controlPath = join(root, "control.sqlite");
  const seed = new Store(controlPath),
    a = seed.create(owner, "Owned A"),
    b = seed.create(owner, "Owned B"),
    noSlot = seed.create(owner, "No hosting slot"),
    foreign = seed.create(discordOwner("1550000000000000006"), "Foreign");
  const sessionId = randomBytes(32).toString("hex"),
    csrf = randomBytes(24).toString("hex");
  seed.db
    .prepare("INSERT INTO sessions VALUES(?,?,?,?)")
    .run(sessionId, owner, csrf, Date.now() + 600000);
  seed.close();
  const image =
    process.env.RUN_GVISOR_TESTS === "true"
      ? process.env.SANDBOX_IMAGE!
      : "sha256:" + "a".repeat(64);
  const executor: Executor =
    process.env.RUN_GVISOR_TESTS === "true"
      ? new GvisorExecutor(image)
      : { kind: "test-only", image, execute };
  const broker = new Broker(
    join(root, "runner"),
    executor,
    [a, b].map((project, index) => ({
      owner,
      bot: project.id,
      guildId,
      channelIds: [(BigInt(channelId) + BigInt(index)).toString()],
      expiresAt: new Date(Date.now() + 600000).toISOString(),
    })),
  );
  const backend = new EncryptedSqliteSecretBackend(
    broker.db,
    Buffer.alloc(32, 9),
  );
  const clients: Client[] = [],
    calls: string[] = [];
  const platform = new DiscordPlatformRuntime(broker, {
    secretBackend: backend,
    reservedApplicationIds: ["1550000000000000009"],
    commandsAllowed,
    provider: {
      async verify(value, app, account) {
        assert.equal(value, token);
        assert.equal(account, owner);
        return {
          applicationId: app,
          botUserId,
          installable: true,
          brand: {
            displayName: "Owned remote bot",
            applicationName: "Owned application",
            avatarUrl: null,
          },
        };
      },
      async installation() {
        return { status: "ready" };
      },
    },
    createClient(options, lease) {
      const client = new Client(options);
      let ready = false;
      const commands = {
        fetch: async () => new Collection(),
        create: async () => {
          calls.push("register");
          return { id: "1550000000000000100" };
        },
      };
      const guild = {
        id: guildId,
        members: { fetchMe: async () => ({ id: lease.botUserId }) },
      };
      Object.defineProperties(client, {
        user: {
          value: Reflect.construct(ClientUser, [
            client,
            {
              id: lease.botUserId,
              username: "Synthetic",
              discriminator: "0",
              bot: true,
            },
          ]),
        },
        application: { value: { id: lease.applicationId, commands } },
        isReady: { value: () => ready },
        login: {
          value: async (value: string) => {
            assert.equal(value, token);
            ready = true;
            client.emit(Events.ClientReady, client as never);
            return "synthetic";
          },
        },
        destroy: {
          value: async () => {
            ready = false;
          },
        },
      });
      client.channels.fetch = async (id) =>
        ({
          id,
          type: ChannelType.GuildText,
          guildId,
          guild,
          permissionsFor: () => ({ bitfield: 3072n }),
        }) as never;
      clients.push(client);
      return client;
    },
  });
  const socket = join(root, "runner.sock"),
    control = await listenControl(broker, socket, platform),
    endpoint = new RestrictedDiscordPlatformClient(socket, { approved: true });
  let oauthGate: ReturnType<typeof deferred> | undefined;
  let entered = deferred();
  const provider = discordGuildAuthorizationProvider(
    {
      origin,
      clientId: "1550000000000000009",
      clientSecret: "synthetic-oauth-secret",
    },
    async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith("/token")) {
        entered.release();
        await oauthGate?.wait;
        return Response.json({
          access_token: oauthAccess,
          token_type: "Bearer",
          scope: "identify guilds",
          expires_in: 600,
        });
      }
      if (url.endsWith("users/@me")) return Response.json({ id: userId });
      return Response.json([{ id: guildId, owner: false, permissions: "32" }]);
    },
  );
  const hosting = new HostingProvider("mock");
  hosting.archive = (project) => broker.archive(project.owner, project.id);
  const web = await createApp({
    dataPath: controlPath,
    fixture: true,
    publicOrigin: origin,
    hosting,
    discordRemote: { endpoint, approval, guildAuthorizationProvider: provider },
  });
  const headers = {
    origin,
    cookie: "session=" + sessionId,
    "x-csrf-token": csrf,
    "idempotency-key": randomUUID(),
  };
  const post = (
    projectId: string,
    suffix: string,
    payload: unknown,
    customHeaders: Record<string, string> = headers,
  ) =>
    web.app.inject({
      method: "POST",
      url: `/api/bots/${projectId}/${suffix}`,
      headers: customHeaders,
      payload: payload as Record<string, unknown>,
    });
  async function startAuthorization(projectId: string) {
    const started = await post(projectId, "discord-guild-authorization", {
      guildId,
      channelIds: [channelId],
      defaultMessages: true,
    });
    assert.equal(started.statusCode, 200);
    const cookie = String(started.headers["set-cookie"]).split(";")[0],
      url = new URL(started.json().url);
    return {
      callback:
        "/api/auth/callback?code=synthetic-code&state=" +
        url.searchParams.get("state"),
      headers: { cookie: headers.cookie + "; " + cookie },
      started,
    };
  }
  return {
    ...web,
    root,
    image,
    broker,
    platform,
    endpoint,
    a,
    b,
    noSlot,
    foreign,
    owner,
    headers,
    post,
    startAuthorization,
    clients,
    calls,
    pauseOAuth() {
      entered = deferred();
      oauthGate = deferred();
      return { entered: entered.wait, release: () => oauthGate!.release() };
    },
    async close() {
      await web.app.close();
      await new Promise<void>((resolve, reject) =>
        control.close((error) => (error ? reject(error) : resolve())),
      );
      await platform.close();
      backend.close();
      await broker.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("web approval cannot broaden BYOB or command features advertised by the root", async () => {
  const f = await fixture(true, {
    managed: true,
    byob: false,
    commands: false,
  });
  try {
    const session = (
      await f.app.inject({ url: "/api/session", headers: f.headers })
    ).json();
    assert.deepEqual(session.discordFeatures, {
      byob: false,
      bindings: false,
      managedIdentity: false,
      commands: false,
      guildAuthorization: false,
    });
    assert.equal(
      (
        await f.app.inject({
          url: `/api/bots/${f.a.id}/byob/private-entry`,
          headers: f.headers,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await f.post(f.a.id, "discord-commands/plan", {
          bindingId: randomUUID(),
        })
      ).statusCode,
      404,
    );
  } finally {
    await f.close();
  }
});
test("actual restricted Unix root composition owns BYOB identities/selection and enforces web session, CSRF, hosting and guild OAuth", async () => {
  const f = await fixture();
  try {
    const connected = await f.post(f.a.id, "byob", {
      applicationId,
      token,
      consent: true,
    });
    assert.equal(connected.statusCode, 200);
    const identity = connected.json();
    assert(!connected.body.includes(token));
    assert(!connected.body.includes("secretRef"));
    assert.equal(
      (
        f.broker.db.prepare("SELECT count(*) n FROM byob_identities").get() as {
          n: number;
        }
      ).n,
      1,
    );
    assert.equal(
      f.store.db
        .prepare("SELECT name FROM sqlite_master WHERE name='byob_identities'")
        .get(),
      undefined,
    );
    const selected = await f.post(f.a.id, "discord-identity", {
      identityId: identity.identityId,
    });
    assert.equal(selected.statusCode, 200);
    assert.equal(
      f.store.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='discord_project_identities'",
        )
        .get(),
      undefined,
    );
    assert.equal(
      (
        await f.post(f.foreign.id, "discord-identity", {
          identityId: identity.identityId,
        })
      ).statusCode,
      404,
    );
    assert.equal(
      (
        await f.post(f.noSlot.id, "discord-identity", {
          identityId: identity.identityId,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await f.post(
          f.a.id,
          "discord-guild-authorization",
          { guildId, channelIds: [channelId], defaultMessages: true },
          { ...f.headers, "x-csrf-token": "wrong" },
        )
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await f.post(f.a.id, "discord-bindings/proof", {
          guildId,
          channelIds: [channelId],
          defaultMessages: true,
        })
      ).statusCode,
      400,
    );
    const flow = await f.startAuthorization(f.a.id);
    assert.equal(
      new URL(flow.started.json().url).searchParams.get("scope"),
      "identify guilds",
    );
    const callback = await f.app.inject({
      url: flow.callback,
      headers: flow.headers,
    });
    assert.equal(callback.statusCode, 302);
    assert.equal(
      (await f.app.inject({ url: flow.callback, headers: flow.headers }))
        .statusCode,
      401,
    );
    const bindings = (
      await f.app.inject({
        url: `/api/bots/${f.a.id}/discord-bindings`,
        headers: f.headers,
      })
    ).json().bindings;
    assert.equal(bindings.length, 1);
    assert.equal(bindings[0].usable, true);
    assert.equal(
      (
        await f.post(f.a.id, "discord-commands/plan", {
          bindingId: bindings[0].bindingId,
        })
      ).statusCode,
      404,
    );
    const record = f.store.db
      .prepare("SELECT json FROM bots WHERE id=?")
      .get(f.a.id) as { json: string };
    assert(!record.json.includes(token));
    assert(!record.json.includes(oauthAccess));
    assert.equal(
      (
        f.store.db.prepare("SELECT count(*) n FROM auth_challenges").get() as {
          n: number;
        }
      ).n,
      0,
    );
  } finally {
    await f.close();
  }
});
test("guild OAuth callback refuses session loss, selection generation changes and project deletion during exchange", async () => {
  for (const failure of ["session", "identity", "delete"] as const) {
    const f = await fixture();
    try {
      const identity = (
        await f.post(f.a.id, "byob", { applicationId, token, consent: true })
      ).json();
      await f.post(f.a.id, "discord-identity", {
        identityId: identity.identityId,
      });
      const flow = await f.startAuthorization(f.a.id),
        gate = f.pauseOAuth();
      const callback = f.app.inject({
        url: flow.callback,
        headers: flow.headers,
      });
      await gate.entered;
      if (failure === "session")
        f.store.db.prepare("DELETE FROM sessions").run();
      if (failure === "identity")
        await f.post(f.a.id, `byob/${identity.identityId}/rotate`, {
          token,
          consent: true,
        });
      if (failure === "delete")
        await f.post(f.a.id, "delete", {
          confirmName: f.a.name,
          acknowledgeRetention: true,
        });
      gate.release();
      assert.equal((await callback).statusCode, 401);
      assert.equal(
        (
          f.broker.db
            .prepare("SELECT count(*) n FROM discord_bindings")
            .get() as { n: number }
        ).n,
        0,
      );
      assert.equal(
        (
          f.broker.db
            .prepare(
              "SELECT count(*) n FROM discord_runtime_guild_authorizations",
            )
            .get() as { n: number }
        ).n,
        0,
      );
      assert.equal(
        (
          f.store.db
            .prepare("SELECT count(*) n FROM auth_challenges")
            .get() as { n: number }
        ).n,
        0,
      );
    } finally {
      await f.close();
    }
  }
});
test("remote app registers explicitly approved immutable commands and dispatches v2 through the actual native Worker", async () => {
  const f = await fixture(true);
  try {
    const files = starter("Counter", "{count}");
    files["bot.json"] = JSON.stringify({
      schemaVersion: 1,
      name: "Counter",
      description: "Count",
      commands: {
        version: 1,
        commands: [{ name: "count", description: "Count" }],
      },
    });
    const tests = await testFiles(files);
    assert(tests.passed, JSON.stringify(tests.cases));
    const version: Version = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      hash: digest(files),
      files,
      tests,
      artifact: tests.artifact,
      runnerImage: f.image,
    };
    await f.broker.deploy(owner, f.a.id, version);
    const identity = (
      await f.post(f.a.id, "byob", { applicationId, token, consent: true })
    ).json();
    await f.post(f.a.id, "discord-identity", {
      identityId: identity.identityId,
    });
    const flow = await f.startAuthorization(f.a.id);
    assert.equal(
      (await f.app.inject({ url: flow.callback, headers: flow.headers }))
        .statusCode,
      302,
    );
    const binding = (
      await f.app.inject({
        url: `/api/bots/${f.a.id}/discord-bindings`,
        headers: f.headers,
      })
    ).json().bindings[0];
    const plan = await f.post(f.a.id, "discord-commands/plan", {
      bindingId: binding.bindingId,
    });
    assert.equal(plan.statusCode, 200);
    assert.equal(
      (
        await f.post(f.a.id, "discord-commands/register", {
          bindingId: binding.bindingId,
          digest: plan.json().digest,
          confirm: true,
        })
      ).statusCode,
      200,
    );
    assert(f.calls.includes("register"));
    const event = {
      version: 2,
      kind: "discord.message",
      id: "1550000000000000300",
      identityId: identity.identityId,
      applicationId,
      credentialGeneration: identity.credentialGeneration,
      bindingId: binding.bindingId,
      releaseHash: version.hash,
      guildId,
      channelId,
      authorId: userId,
      author: "Synthetic human",
      text: "count",
      mentioned: true,
    };
    const scope = { ownerId: owner, projectId: f.a.id };
    const first = await f.broker.dispatchCapability(scope, event);
    assert.equal(first.actions[0].response.text, "1");
    const second = await f.broker.dispatchCapability(scope, {
      ...event,
      id: "1550000000000000301",
    });
    assert.equal(second.actions[0].response.text, "2");
    await f.post(f.b.id, "discord-identity", {
      identityId: identity.identityId,
    });
    assert.equal(
      (
        await f.post(f.a.id, "delete", {
          confirmName: f.a.name,
          acknowledgeRetention: true,
        })
      ).statusCode,
      200,
    );
    assert.equal(
      (
        await f.app.inject({
          url: `/api/bots/${f.b.id}/byob`,
          headers: f.headers,
        })
      ).json()[0].status,
      "ready",
    );
    await assert.rejects(
      f.broker.dispatchCapability(scope, {
        ...event,
        id: "1550000000000000302",
      }),
    );
  } finally {
    await f.close();
  }
});
