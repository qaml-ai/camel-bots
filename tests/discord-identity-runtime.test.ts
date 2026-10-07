import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  Client,
  ClientUser,
  Collection,
  Events,
  Message,
  ChannelType,
} from "discord.js";
import {
  DiscordIdentityRuntime,
  type RuntimeLease,
  type DiscordIdentityRuntimeOptions,
} from "../runner/discord-identity-runtime.ts";
import { ByobIdentityService } from "../server/byob-service.ts";
import { ByobIdentityStore } from "../server/byob-store.ts";
import {
  ByobCredentialVault,
  EncryptedSqliteSecretBackend,
} from "../server/byob-vault.ts";
import {
  fixture,
  manifest,
  guild,
  channel,
  guild2,
  channel2,
  user,
  commandId,
} from "./helpers/managed-discord.ts";

function gate() {
  let release!: () => void;
  let enter!: () => void;
  return {
    hold: new Promise<void>((r) => {
      release = r;
    }),
    entered: new Promise<void>((r) => {
      enter = r;
    }),
    release: () => release(),
    enter: () => enter(),
  };
}
async function until(check: () => boolean) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    assert(Date.now() < deadline, "synthetic runtime did not settle");
    await new Promise((r) => setTimeout(r, 5));
  }
}
const projection = (
  identity: ReturnType<ReturnType<typeof fixture>["identity"]>,
): RuntimeLease => {
  const { status: _status, ...lease } = identity;
  return lease;
};
const credential = <T>(consume: (token: string) => Promise<T>) =>
  consume("synthetic-private-runtime-credential");
function syntheticClients() {
  const clients: {
    client: Client;
    lease: RuntimeLease;
    signal: AbortSignal;
    destroyed: number;
    logins: number;
    sdkReady: boolean;
  }[] = [];
  let loginGate: ReturnType<typeof gate> | undefined;
  let readyAtLogin = true;
  let destroyFails = false;
  const factory: NonNullable<DiscordIdentityRuntimeOptions["createClient"]> = (
    options,
    lease,
    signal,
  ) => {
    const client = new Client(options);
    const record = {
      client,
      lease,
      signal,
      destroyed: 0,
      logins: 0,
      sdkReady: false,
    };
    clients.push(record);
    const bot = {
      id: lease.botUserId,
      username: "Synthetic",
      discriminator: "0",
      bot: true,
    };
    Object.defineProperties(client, {
      user: { value: Reflect.construct(ClientUser, [client, bot]) },
      application: { value: { id: lease.applicationId }, configurable: true },
      isReady: { value: () => record.sdkReady },
      login: {
        value: async (token: string) => {
          assert(token.startsWith("synthetic-"));
          record.logins++;
          const wait = loginGate;
          if (wait) {
            wait.enter();
            await wait.hold;
          }
          record.sdkReady = readyAtLogin;
          if (record.sdkReady) client.emit(Events.ClientReady, client as never);
          return "synthetic-login-result";
        },
      },
      destroy: {
        value: async () => {
          record.destroyed++;
          record.sdkReady = false;
          if (destroyFails) throw Error("synthetic-private-runtime-credential");
        },
      },
    });
    return client;
  };
  return {
    clients,
    factory,
    setLoginGate: (value: typeof loginGate) => {
      loginGate = value;
    },
    setReadyAtLogin: (value: boolean) => {
      readyAtLogin = value;
    },
    setDestroyFails: (value: boolean) => {
      destroyFails = value;
    },
  };
}

test("trusted Client factory snapshots the lease and readiness requires real SDK readiness plus durable authority", async () => {
  const f = fixture(),
    sdk = syntheticClients();
  sdk.setReadyAtLogin(false);
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: (lease) =>
      lease.credentialGeneration === f.identity().credentialGeneration &&
      f.identity().status === "ready",
  });
  try {
    const input = { ...projection(f.identity()) };
    await runtime.start(input, credential);
    const c = sdk.clients[0];
    assert(Object.isFrozen(c.lease));
    assert.deepEqual(
      Object.keys(c.lease).sort(),
      [
        "identityId",
        "kind",
        "applicationId",
        "botUserId",
        "credentialGeneration",
      ].sort(),
    );
    assert.equal(runtime.ready(input.identityId, 1), false);
    c.sdkReady = true;
    c.client.emit(Events.ClientReady, c.client as never);
    assert.equal(runtime.ready(input.identityId, 1), true);
    input.credentialGeneration = 20;
    assert.equal(c.lease.credentialGeneration, 1);
    f.rotate();
    assert.equal(runtime.ready(input.identityId, 1), false);
    await assert.rejects(
      runtime.start(
        { ...projection(f.identity()), secretRef: "forbidden" } as RuntimeLease,
        credential,
      ),
    );
    assert.equal(sdk.clients.length, 1);
  } finally {
    await runtime.close();
    f.close();
  }
});

test("concurrent starts serialize, synchronous rotation cancels hanging login, and old stop cannot close replacement", async () => {
  const f = fixture(),
    sdk = syntheticClients(),
    wait = gate();
  sdk.setLoginGate(wait);
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: (l) =>
      l.credentialGeneration === f.identity().credentialGeneration,
  });
  try {
    const first = runtime.start(projection(f.identity()), credential);
    const rejected = assert.rejects(first, /runtime unavailable/);
    await wait.entered;
    f.rotate();
    runtime.fence(f.identityId, 2);
    assert(sdk.clients[0].signal.aborted);
    assert.equal(runtime.ready(f.identityId, 1), false);
    sdk.setLoginGate(undefined);
    await Promise.all([
      runtime.start(projection(f.identity()), credential),
      runtime.start(projection(f.identity()), credential),
      runtime.stop(f.identityId, 2),
    ]);
    await rejected;
    assert.equal(sdk.clients.length, 2);
    assert.equal(sdk.clients[1].logins, 1);
    assert.equal(sdk.clients[1].destroyed, 0);
    assert.equal(runtime.ready(f.identityId, 2), true);
    wait.release();
    await until(() => sdk.clients[0].destroyed >= 2);
    sdk.clients[0].client.emit(
      Events.ClientReady,
      sdk.clients[0].client as never,
    );
    assert.equal(runtime.ready(f.identityId, 1), false);
    assert.equal(runtime.ready(f.identityId, 2), true);
    await runtime.stop(f.identityId, 1);
    assert.equal(sdk.clients[1].destroyed, 0);
  } finally {
    wait.release();
    await runtime.close();
    f.close();
  }
});

test("bounded startup and retryable shutdown sanitize diagnostics and never revive delayed login", async () => {
  const f = fixture(),
    sdk = syntheticClients(),
    wait = gate();
  sdk.setLoginGate(wait);
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: () => true,
    operationTimeoutMs: 30,
  });
  try {
    await assert.rejects(
      runtime.start(projection(f.identity()), credential),
      (error: Error) => {
        assert(!error.message.includes("private"));
        return true;
      },
    );
    assert.equal(runtime.ready(f.identityId, 1), false);
    wait.release();
    await until(() => sdk.clients[0].destroyed >= 2);
    sdk.setLoginGate(undefined);
    await runtime.start(projection(f.identity()), credential);
    sdk.setDestroyFails(true);
    await assert.rejects(
      runtime.stop(f.identityId, 2),
      /operation unavailable/,
    );
    assert.equal(runtime.ready(f.identityId, 1), false);
    sdk.setDestroyFails(false);
    await runtime.stop(f.identityId, 2);
    assert(sdk.clients[1].destroyed >= 2);
  } finally {
    wait.release();
    sdk.setDestroyFails(false);
    await runtime.close();
    f.close();
  }
});

for (const change of [
  "cache fence",
  "durable rotation",
  "project deletion",
] as const) {
  test(`factory registration uses captured sixth lease; ${change} during command fetch prevents mutation`, async () => {
    const f = fixture(),
      sdk = syntheticClients(),
      wait = gate();
    let mutations = 0;
    const runtime = new DiscordIdentityRuntime({
      createClient: sdk.factory,
      isCurrent: (l) =>
        l.credentialGeneration === f.identity().credentialGeneration,
      capability: {
        routing: f.routing,
        actions: f.actions,
        execute: async () => ({ actions: [] }),
      },
    });
    try {
      const b = await f.bind(),
        plan = f.routing.planCommands(
          f.scope,
          b.bindingId,
          manifest,
          "a".repeat(64),
        );
      await runtime.start(projection(f.identity()), credential);
      Object.defineProperty(sdk.clients[0].client, "application", {
        value: {
          id: f.identity().applicationId,
          commands: {
            fetch: async () => {
              wait.enter();
              await wait.hold;
              return new Collection();
            },
            create: async () => {
              mutations++;
              return { id: commandId };
            },
            edit: async () => {
              mutations++;
              return { id: commandId };
            },
          },
        },
      });
      const pending = runtime.registerCommands(
        f.scope,
        b.bindingId,
        plan.digest,
        f.identityId,
        1,
      );
      const rejected = assert.rejects(pending, /command transport unavailable/);
      await wait.entered;
      if (change === "cache fence") runtime.fence(f.identityId, 2);
      else if (change === "durable rotation") f.rotate();
      else f.deleteProject();
      wait.release();
      await rejected;
      assert.equal(mutations, 0);
      assert.equal(f.routing.commandRecord(b.bindingId)?.commandId, undefined);
      if (change === "project deletion") {
        assert.equal(runtime.ready(f.identityId, 1), true);
        assert.equal(sdk.clients[0].destroyed, 0);
      }
    } finally {
      wait.release();
      await runtime.close();
      f.close();
    }
  });
}

test("project deletion fences its in-flight effect while the same identity continues serving another project", async () => {
  const f = fixture(),
    sdk = syntheticClients(),
    wait = gate(),
    events: unknown[] = [],
    sent: unknown[] = [];
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: (l) =>
      l.credentialGeneration === f.identity().credentialGeneration,
    capability: {
      routing: f.routing,
      actions: f.actions,
      execute: async (scope, event) => {
        events.push(event);
        if (scope.projectId === f.scope.projectId) {
          wait.enter();
          await wait.hold;
        }
        return {
          actions: [{ type: "reply", response: { text: "Synthetic reply" } }],
        };
      },
    },
  });
  try {
    await f.bind();
    await f.bind(f.other, { guildId: guild2, channelIds: [channel2] });
    await runtime.start(projection(f.identity()), credential);
    const client = sdk.clients[0].client;
    const channels = new Map(
      [
        [channel, guild],
        [channel2, guild2],
      ].map(([id, guildId]) => [
        id,
        {
          id,
          guildId,
          type: ChannelType.GuildText,
          send: async (payload: unknown) => {
            sent.push(payload);
          },
        },
      ]),
    );
    for (const [id, c] of channels) client.channels.cache.set(id, c as never);
    Object.defineProperty(client.channels, "fetch", {
      value: async (id: string) => channels.get(id),
    });
    const message = (id: string, g: string, ch: string) =>
      Reflect.construct(Message, [
        client,
        {
          id,
          channel_id: ch,
          guild_id: g,
          type: 0,
          content: `<@${f.identity().botUserId}> hello`,
          author: {
            id: user,
            username: "Human",
            discriminator: "0",
            bot: false,
          },
          mentions: [
            {
              id: f.identity().botUserId,
              username: "Synthetic",
              discriminator: "0",
              bot: true,
            },
          ],
          mention_roles: [],
          mention_everyone: false,
          attachments: [],
          embeds: [],
        },
      ]) as Message;
    Reflect.apply(client.emit, client, [
      Events.MessageCreate,
      message("1556799758314635701", guild, channel),
    ]);
    await wait.entered;
    f.deleteProject();
    wait.release();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 0);
    assert.equal(runtime.ready(f.identityId, 1), true);
    Reflect.apply(client.emit, client, [
      Events.MessageCreate,
      message("1556799758314635702", guild2, channel2),
    ]);
    await until(() => sent.length === 1);
    assert.equal(events.length, 2);
    assert.equal(sdk.clients[0].destroyed, 0);
    assert(!JSON.stringify(events).includes("private"));
    assert(!JSON.stringify(events).includes("secretRef"));
  } finally {
    wait.release();
    await runtime.close();
    f.close();
  }
});

test("replacement factory routes a fresh binding and registers its commands; stale Client cannot adopt the new generation", async () => {
  const f = fixture(),
    sdk = syntheticClients(),
    events: unknown[] = [];
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: (lease) =>
      lease.credentialGeneration === f.identity().credentialGeneration,
    capability: {
      routing: f.routing,
      actions: f.actions,
      execute: async (_scope, event) => {
        events.push(event);
        return { actions: [] };
      },
    },
  });
  try {
    await f.bind();
    await runtime.start(projection(f.identity()), credential);
    const old = sdk.clients[0].client;
    f.rotate();
    runtime.fence(f.identityId, 2);
    const binding = await f.bind();
    await runtime.start(projection(f.identity()), credential);
    const client = sdk.clients[1].client;
    const ch = { id: channel, guildId: guild, type: ChannelType.GuildText };
    for (const transport of [old, client]) {
      transport.channels.cache.set(channel, ch as never);
      const event = Reflect.construct(Message, [
        transport,
        {
          id: "1556799758314635801",
          channel_id: channel,
          guild_id: guild,
          type: 0,
          content: `<@${f.identity().botUserId}> hello`,
          author: {
            id: user,
            username: "Human",
            discriminator: "0",
            bot: false,
          },
          mentions: [
            {
              id: f.identity().botUserId,
              username: "Synthetic",
              discriminator: "0",
              bot: true,
            },
          ],
          mention_roles: [],
          mention_everyone: false,
          attachments: [],
          embeds: [],
        },
      ]);
      Reflect.apply(transport.emit, transport, [Events.MessageCreate, event]);
      if (transport === old) assert.equal(events.length, 0);
    }
    await until(() => events.length === 1);
    assert.equal(
      (events[0] as { credentialGeneration: number }).credentialGeneration,
      2,
    );
    assert.equal(old.listenerCount(Events.MessageCreate), 0);
    let mutations = 0;
    Object.defineProperty(client, "application", {
      value: {
        id: f.identity().applicationId,
        commands: {
          fetch: async () => new Collection(),
          create: async () => {
            mutations++;
            return { id: commandId };
          },
        },
      },
    });
    const plan = f.routing.planCommands(
      f.scope,
      binding.bindingId,
      manifest,
      "a".repeat(64),
    );
    await assert.rejects(
      runtime.registerCommands(
        f.scope,
        binding.bindingId,
        plan.digest,
        f.identityId,
        1,
      ),
    );
    assert.equal(mutations, 0);
    await runtime.registerCommands(
      f.scope,
      binding.bindingId,
      plan.digest,
      f.identityId,
      2,
    );
    assert.equal(mutations, 1);
    assert.equal(f.routing.commandRecord(binding.bindingId)?.phase, "ready");
    assert.equal(runtime.ready(f.identityId, 2), true);
  } finally {
    await runtime.close();
    f.close();
  }
});

test("timed-out command read cancels its transport and a late result cannot mutate Discord", async () => {
  const f = fixture(),
    sdk = syntheticClients(),
    wait = gate();
  let mutations = 0;
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: () => true,
    operationTimeoutMs: 30,
    capability: {
      routing: f.routing,
      actions: f.actions,
      execute: async () => ({ actions: [] }),
    },
  });
  try {
    const binding = await f.bind();
    const plan = f.routing.planCommands(
      f.scope,
      binding.bindingId,
      manifest,
      "a".repeat(64),
    );
    await runtime.start(projection(f.identity()), credential);
    Object.defineProperty(sdk.clients[0].client, "application", {
      value: {
        id: f.identity().applicationId,
        commands: {
          fetch: async () => {
            wait.enter();
            await wait.hold;
            return new Collection();
          },
          create: async () => {
            mutations++;
            return { id: commandId };
          },
        },
      },
    });
    await assert.rejects(
      runtime.registerCommands(
        f.scope,
        binding.bindingId,
        plan.digest,
        f.identityId,
        1,
      ),
    );
    assert.equal(runtime.ready(f.identityId, 1), false);
    assert(sdk.clients[0].signal.aborted);
    const closing = runtime.close();
    wait.release();
    await closing;
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(mutations, 0);
  } finally {
    wait.release();
    await runtime.close();
    f.close();
  }
});

test("concrete BYOB vault/service factory rotates credentials; network disconnect and stale 401 preserve replacement", async () => {
  const db = new DatabaseSync(":memory:"),
    store = new ByobIdentityStore(db),
    encrypted = new EncryptedSqliteSecretBackend(db, randomBytes(32)),
    vault = new ByobCredentialVault(db, encrypted),
    sdk = syntheticClients();
  const ownerId = "owner-a",
    context = { ownerId, projectId: randomUUID() },
    applicationId = "1556799758314635330",
    botUserId = "1556799758314635331";
  let service!: ByobIdentityService;
  const runtime = new DiscordIdentityRuntime({
    createClient: sdk.factory,
    isCurrent: (lease) => {
      const identity = store.get(ownerId, lease.identityId);
      return (
        identity.botUserId === lease.botUserId &&
        identity.kind === lease.kind &&
        store.isCurrent({ ownerId, ...lease })
      );
    },
    reportCredentialRevocation: (lease) =>
      service.reportCredentialRevocation(ownerId, lease),
  });
  service = new ByobIdentityService(
    store,
    vault,
    {
      verify: async () => ({
        applicationId,
        botUserId,
        installable: true,
        brand: {
          displayName: "Synthetic",
          applicationName: "Synthetic app",
          avatarUrl: null,
        },
      }),
      installation: async () => ({ status: "ready" }),
    },
    runtime,
    {
      assertProject: (owner, project) => {
        assert.equal(owner, ownerId);
        assert.equal(project, context.projectId);
      },
      authorizeInstallation: async () => {},
      applicationAvailable: () => true,
    },
  );
  try {
    await service.reconcile();
    const connected = await service.connect(context, {
      applicationId,
      token: "synthetic-private-first-credential",
      consent: true,
    });
    assert.equal(runtime.ready(connected.identityId, 1), true);
    sdk.clients[0].client.emit(
      Events.ShardDisconnect,
      { code: 1006 } as never,
      0,
    );
    assert.equal(runtime.ready(connected.identityId, 1), false);
    assert.equal(store.get(ownerId, connected.identityId).status, "ready");
    sdk.clients[0].client.emit(Events.ShardResume, 0, 0);
    assert.equal(runtime.ready(connected.identityId, 1), true);
    const rotated = await service.rotate(context, connected.identityId, {
      token: "synthetic-private-second-credential",
      consent: true,
    });
    assert.equal(rotated.credentialGeneration, 2);
    assert.equal(runtime.ready(connected.identityId, 2), true);
    sdk.clients[0].client.emit(
      Events.Error,
      Object.assign(new Error("private diagnostic"), { status: 401 }),
    );
    sdk.clients[0].client.emit(
      Events.ShardDisconnect,
      { code: 4004 } as never,
      0,
    );
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(store.get(ownerId, connected.identityId).status, "ready");
    sdk.clients[1].client.emit(
      Events.Error,
      Object.assign(new Error("private diagnostic"), { status: 401 }),
    );
    assert.equal(runtime.ready(connected.identityId, 2), false);
    await until(
      () => store.get(ownerId, connected.identityId).status === "revoked",
    );
    assert.equal(
      store.get(ownerId, connected.identityId).credentialGeneration,
      3,
    );
    assert.equal(
      (
        await service.reportCredentialRevocation(ownerId, {
          identityId: connected.identityId,
          applicationId,
          credentialGeneration: 2,
        })
      ).revoked,
      false,
    );
    await service.reconcile();
  } finally {
    await runtime.close();
    encrypted.close();
    db.close();
  }
});
