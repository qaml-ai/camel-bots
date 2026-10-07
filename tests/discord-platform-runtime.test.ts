import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { Events, GatewayIntentBits } from "discord.js";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { starter, digest, type Version } from "../server/domain.ts";
import { execute, testFiles } from "../server/sandbox.ts";
import { GvisorExecutor, type Executor } from "../runner/gvisor.ts";
import { assertPublicDiscordResult } from "../server/discord-platform-rpc.ts";
import {
  trustedPlatformFixture,
  trustedDiscordClients,
  gate,
  until,
} from "./helpers/trusted-discord-runtime.ts";
import {
  manifest,
  guild,
  channel,
  guild2,
  channel2,
  user,
} from "./helpers/managed-discord.ts";
import type { DiscordPlatformRuntimeOptions } from "../runner/discord-platform-runtime.ts";
import type { RoutingIdentity } from "../server/discord-capabilities.ts";

const app = "1556799758314635330",
  token = "synthetic-private-platform-first",
  replacement = "synthetic-private-platform-second";
async function connect(f: Awaited<ReturnType<typeof trustedPlatformFixture>>) {
  const identity = (await f.endpoint.call({
    method: "identity.connect",
    scope: f.scope,
    payload: { applicationId: app, token, consent: true },
  })) as { identityId: string };
  await f.endpoint.call({
    method: "selection.set",
    scope: f.scope,
    payload: { identityId: identity.identityId },
  });
  return identity.identityId;
}
async function bind(
  f: Awaited<ReturnType<typeof trustedPlatformFixture>>,
  scope = f.scope,
  guildId = guild,
  channelId = channel,
) {
  const selection = (await f.endpoint.call({
    method: "selection.get",
    scope,
  })) as { identity: RoutingIdentity };
  await f.endpoint.call({
    method: "guild.authorize",
    scope,
    payload: {
      identity: selection.identity,
      guildId,
      channelIds: [channelId],
      expiresAt: Date.now() + 240000,
    },
  });
  const proof = await f.endpoint.call({
    method: "binding.proof",
    scope,
    payload: { guildId, channelIds: [channelId], defaultMessages: true },
  });
  return (await f.endpoint.call({
    method: "binding.bind",
    scope,
    payload: proof,
  })) as { bindingId: string };
}

test("restricted Unix composition owns one root identity/vault/routing database and requires an existing hosted scope", async () => {
  const f = await trustedPlatformFixture();
  try {
    assert.deepEqual(await f.endpoint.call({ method: "features" }), {
      byob: true,
      bindings: true,
      managedIdentity: false,
      commands: false,
    });
    await assert.rejects(
      f.endpoint.call({
        method: "identity.list",
        scope: { ...f.scope, projectId: randomUUID() },
      }),
    );
    const privateBody = { applicationId: app, token, consent: true };
    const identity = (await f.platform.call({
      method: "identity.connect",
      scope: f.scope,
      payload: privateBody,
    })) as { identityId: string };
    assert(!("token" in privateBody));
    assertPublicDiscordResult(identity);
    assert(!JSON.stringify(identity).includes(token));
    await f.endpoint.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: identity.identityId },
    });
    const tables = (
      f.broker.db
        .prepare("SELECT name FROM sqlite_master WHERE type='table'")
        .all() as { name: string }[]
    ).map((row) => row.name);
    for (const table of [
      "byob_identities",
      "byob_secrets",
      "byob_secret_blobs",
      "discord_runtime_selections",
      "discord_bindings",
    ])
      assert(tables.includes(table));
    assert.equal(
      f.broker.db.prepare("SELECT count(*) n FROM byob_identities").get()!.n,
      1,
    );
    await assert.rejects(
      f.endpoint.call({
        method: "selection.set",
        scope: { ...f.scope, ownerId: "other-owner" },
        payload: { identityId: identity.identityId },
      }),
    );
    await assert.rejects(
      f.endpoint.call({
        method: "commands.plan",
        scope: f.scope,
        payload: { bindingId: randomUUID() },
      }),
    );
    await assert.rejects(
      f.endpoint.call({
        method: "binding.proof",
        scope: f.scope,
        payload: {
          guildId: guild,
          channelIds: [channel],
          defaultMessages: true,
        },
      }),
    );
    assert.equal(
      f.sdk.clients[0].permissionReads,
      0,
      "human authorization precedes provider permission reads",
    );
  } finally {
    await f.close();
  }
});

test("human attestation and actual Client permissions bind the exact selected generation; rotation fences pending permission proof", async () => {
  const f = await trustedPlatformFixture(),
    wait = gate();
  try {
    const id = await connect(f);
    const selected = (await f.endpoint.call({
      method: "selection.get",
      scope: f.scope,
    })) as { identity: RoutingIdentity };
    for (const payload of [
      {
        identity: selected.identity,
        guildId: guild,
        channelIds: [channel],
        expiresAt: Date.now() + 305000,
      },
      {
        identity: { ...selected.identity, credentialGeneration: 2 },
        guildId: guild,
        channelIds: [channel],
        expiresAt: Date.now() + 200000,
      },
    ])
      await assert.rejects(
        f.endpoint.call({ method: "guild.authorize", scope: f.scope, payload }),
      );
    await f.endpoint.call({
      method: "guild.authorize",
      scope: f.scope,
      payload: {
        identity: selected.identity,
        guildId: guild,
        channelIds: [channel],
        expiresAt: Date.now() + 200000,
      },
    });
    f.sdk.setPermissions(1024n);
    await assert.rejects(
      f.endpoint.call({
        method: "binding.proof",
        scope: f.scope,
        payload: {
          guildId: guild,
          channelIds: [channel],
          defaultMessages: true,
        },
      }),
    );
    f.sdk.setPermissions(19456n);
    f.sdk.setPermissionGate(wait);
    const proof = f.endpoint.call({
      method: "binding.proof",
      scope: f.scope,
      payload: { guildId: guild, channelIds: [channel], defaultMessages: true },
    });
    const refused = assert.rejects(proof);
    await wait.entered;
    await f.endpoint.call({
      method: "identity.rotate",
      scope: f.scope,
      payload: { identityId: id, token: replacement, consent: true },
    });
    wait.release();
    await refused;
    assert.equal(
      f.broker.db
        .prepare("SELECT count(*) n FROM discord_binding_proofs")
        .get()!.n,
      0,
    );
    assert.equal(f.sdk.clients[0].destroyed > 0, true);
    await assert.rejects(
      f.endpoint.call({
        method: "binding.proof",
        scope: f.scope,
        payload: {
          guildId: guild,
          channelIds: [channel],
          defaultMessages: true,
        },
      }),
    );
    f.sdk.setPermissionGate(undefined);
    const binding = await bind(f);
    assert(binding.bindingId);
    assert(f.sdk.clients[1].permissionReads > 0);
  } finally {
    wait.release();
    await f.close();
  }
});

test("bounded concurrent private operations cannot activate after timeout; project fences remain available during provider work", async () => {
  const wait = gate();
  const f = await trustedPlatformFixture({
    configure: (base) => ({
      ...base,
      operationTimeoutMs: 40,
      provider: {
        verify: async (_token, applicationId) => {
          wait.enter();
          await wait.hold;
          return {
            applicationId,
            botUserId: applicationId,
            installable: true,
            brand: {
              displayName: "Synthetic",
              applicationName: "Synthetic",
              avatarUrl: null,
            },
          };
        },
        installation: async () => ({ status: "ready" }),
      },
    }),
  });
  try {
    const requests = Array.from({ length: 4 }, (_, index) => {
      const call = f.platform.call({
        method: "identity.connect",
        scope: f.scope,
        payload: {
          applicationId: (BigInt(app) + BigInt(index)).toString(),
          token,
          consent: true,
        },
      });
      return assert.rejects(call, /operation unavailable/);
    });
    await wait.entered;
    await assert.rejects(
      f.platform.call({
        method: "identity.connect",
        scope: f.scope,
        payload: { applicationId: app, token, consent: true },
      }),
    );
    assert.deepEqual(
      await f.platform.call({ method: "project.fence", scope: f.scope }),
      { fenced: true },
    );
    await Promise.all(requests);
    wait.release();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(
      f.broker.db.prepare("SELECT count(*) n FROM byob_identities").get()!.n,
      0,
    );
    assert.equal(
      f.broker.db.prepare("SELECT count(*) n FROM byob_secret_blobs").get()!.n,
      0,
    );
  } finally {
    wait.release();
    await f.close();
  }
});

test("managed-only composition uses the injected Client and historical v2 admission permanently disables legacy fallback", async () => {
  const sdk = trustedDiscordClients();
  const identity: RoutingIdentity = {
    identityId: randomUUID(),
    kind: "managed",
    applicationId: app,
    botUserId: app,
    status: "ready",
    credentialGeneration: 1,
  };
  const client = sdk.factory(
    { intents: [GatewayIntentBits.Guilds] },
    identity,
    new AbortController().signal,
  );
  await client.login(token);
  let current = { ...identity };
  const f = await trustedPlatformFixture({
    configure: (base): DiscordPlatformRuntimeOptions => ({
      reservedApplicationIds: [app],
      managed: {
        client,
        startupIdentity: identity,
        currentIdentity: () => current,
        available: () => true,
      },
      attachManagedGateway: false,
      createClient: base.createClient,
    }),
  });
  try {
    assert.deepEqual(await f.endpoint.call({ method: "features" }), {
      byob: false,
      bindings: true,
      managedIdentity: true,
      commands: false,
    });
    assert.equal(
      client.listenerCount(Events.MessageCreate),
      0,
      "approved host attaches Gateway once",
    );
    assert.equal(f.platform.managedCapability, f.platform.managedCapability);
    assert.equal(f.platform.legacyMessageAdmission(guild, channel), true);
    await f.endpoint.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: identity.identityId },
    });
    assert.equal(f.platform.legacyMessageAdmission(guild, channel), false);
    assert.equal(f.platform.legacyMessageAdmission(guild2, channel2), true);
    const binding = await bind(f);
    await f.endpoint.call({
      method: "binding.disconnect",
      scope: f.scope,
      payload: binding,
    });
    f.broker.db
      .prepare(
        "DELETE FROM discord_runtime_selections WHERE owner=? AND project=?",
      )
      .run(f.scope.ownerId, f.scope.projectId);
    assert.equal(f.platform.legacyMessageAdmission(guild, channel), false);
    current = { ...identity, credentialGeneration: 2 };
    assert.equal(f.platform.legacyMessageAdmission(guild2, channel2), false);
    assert.equal(
      sdk.clients[0].destroyed,
      0,
      "composition cannot destroy injected managed transport",
    );
    await assert.rejects(
      f.endpoint.call({
        method: "identity.connect",
        scope: f.scope,
        payload: { applicationId: app, token, consent: true },
      }),
    );
  } finally {
    await f.close();
    await client.destroy();
  }
});

test("explicit installation policy survives short OAuth attestation and is capped by existing hosted allowance expiry", async () => {
  let now = Date.now();
  const f = await trustedPlatformFixture({
    configure: (base) => ({
      ...base,
      now: () => now,
      bindingLeaseMs: 86400000,
    }),
  });
  try {
    await connect(f);
    const binding = await bind(f);
    const stored = JSON.parse(
      (
        f.broker.db
          .prepare("SELECT json FROM discord_bindings WHERE id=?")
          .get(binding.bindingId) as { json: string }
      ).json,
    );
    assert.equal(
      stored.expiresAt,
      Date.parse(f.broker.allowances[0].expiresAt!),
    );
    now += 300001;
    const list = (await f.endpoint.call({
      method: "binding.list",
      scope: f.scope,
    })) as { bindings: { usable: boolean }[] };
    assert.equal(list.bindings[0].usable, true);
    await assert.rejects(
      f.endpoint.call({
        method: "binding.proof",
        scope: f.scope,
        payload: {
          guildId: guild,
          channelIds: [channel],
          defaultMessages: true,
        },
      }),
    );
    now = stored.expiresAt + 1;
    const expired = (await f.endpoint.call({
      method: "binding.list",
      scope: f.scope,
    })) as { bindings: { usable: boolean }[] };
    assert.equal(expired.bindings[0].usable, false);
  } finally {
    await f.close();
  }
});

test("proven managed revocation durably fences its generation and requires a newly reviewed generation after restart", async () => {
  const sdk = trustedDiscordClients();
  let approved: RoutingIdentity = {
    identityId: randomUUID(),
    kind: "managed",
    applicationId: app,
    botUserId: app,
    status: "ready",
    credentialGeneration: 1,
  };
  const client = sdk.factory(
    { intents: [GatewayIntentBits.Guilds] },
    approved,
    new AbortController().signal,
  );
  await client.login(token);
  const f = await trustedPlatformFixture({
    configure: () => ({
      reservedApplicationIds: [app],
      managed: {
        client,
        startupIdentity: approved,
        currentIdentity: () => approved,
        available: () => true,
      },
    }),
  });
  try {
    await f.endpoint.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: approved.identityId },
    });
    const binding = await bind(f);
    assert.deepEqual(f.platform.revokeManagedCredential(), { revoked: true });
    assert.deepEqual(f.platform.revokeManagedCredential(), { revoked: false });
    assert.equal(
      f.broker.db
        .prepare(
          "SELECT json_extract(json,'$.status') status FROM discord_runtime_managed_identity WHERE id=1",
        )
        .get()!.status,
      "revoked",
    );
    assert.equal(
      JSON.parse(
        (
          f.broker.db
            .prepare("SELECT json FROM discord_bindings WHERE id=?")
            .get(binding.bindingId) as { json: string }
        ).json,
      ).state,
      "revoked",
    );
    client.emit(Events.ClientReady, client as never);
    assert.equal(f.platform.selectionGet(f.scope).identity, null);
    assert.equal(f.platform.legacyMessageAdmission(guild2, channel2), false);
    await assert.rejects(f.restart(), /Managed identity authority differs/);
    approved = { ...approved, credentialGeneration: 2 };
    await f.restart();
    assert.equal(
      f.platform.selectionGet(f.scope).identity?.credentialGeneration,
      2,
    );
    assert.equal(
      f.platform.legacyMessageAdmission(guild, channel),
      false,
      "old v2 admission never becomes legacy fallback",
    );
  } finally {
    await f.close();
    await client.destroy();
  }
});

test("human authorization must still be fresh at bind; absent installation policy preserves the short binding limit", async () => {
  let now = Date.now();
  const f = await trustedPlatformFixture({
    configure: (base) => ({
      ...base,
      now: () => now,
      bindingLeaseMs: 86400000,
    }),
  });
  try {
    await connect(f);
    const selected = (await f.endpoint.call({
      method: "selection.get",
      scope: f.scope,
    })) as { identity: RoutingIdentity };
    await f.endpoint.call({
      method: "guild.authorize",
      scope: f.scope,
      payload: {
        identity: selected.identity,
        guildId: guild,
        channelIds: [channel],
        expiresAt: now + 10000,
      },
    });
    const proof = (await f.endpoint.call({
      method: "binding.proof",
      scope: f.scope,
      payload: { guildId: guild, channelIds: [channel], defaultMessages: true },
    })) as { expiresAt: number };
    now += 11000;
    assert(
      proof.expiresAt > now,
      "installation proof itself remains within its deadline",
    );
    await assert.rejects(
      f.endpoint.call({
        method: "binding.bind",
        scope: f.scope,
        payload: proof,
      }),
    );
    assert.equal(
      f.broker.db.prepare("SELECT count(*) n FROM discord_bindings").get()!.n,
      0,
    );
  } finally {
    await f.close();
  }
  now = Date.now();
  const short = await trustedPlatformFixture({
    configure: (base) => ({ ...base, now: () => now }),
  });
  try {
    await connect(short);
    await bind(short);
    now += 300001;
    const list = (await short.endpoint.call({
      method: "binding.list",
      scope: short.scope,
    })) as { bindings: { usable: boolean }[] };
    assert.equal(list.bindings[0].usable, false);
  } finally {
    await short.close();
  }
});

test("actual SDK Gateway and restricted Unix RPC reach native Worker; restart retains stable-user SQL and project deletion preserves reusable identity", async () => {
  const image =
    process.env.RUN_GVISOR_TESTS === "true"
      ? process.env.SANDBOX_IMAGE!
      : "sha256:" + "a".repeat(64);
  const executor: Executor =
    process.env.RUN_GVISOR_TESTS === "true"
      ? new GvisorExecutor(image)
      : { kind: "test-only", image, execute };
  if (executor instanceof GvisorExecutor) executor.preflight();
  const f = await trustedPlatformFixture({
    executor,
    configure: (base) => ({ ...base, commandsAllowed: true }),
  });
  try {
    const source = starter();
    source["bot.json"] = JSON.stringify({
      schemaVersion: 1,
      name: "Native count",
      description: "Stable users",
      commands: manifest,
    });
    source["migrations.json"] = JSON.stringify([
      {
        version: 1,
        statements: [
          "CREATE TABLE visits(user TEXT PRIMARY KEY,count INTEGER NOT NULL)",
        ],
      },
    ]);
    source["bot.js"] =
      "export function handle(event,storage){if(event.version===1)return {actions:event.mentioned?[{type:'reply',text:'Legacy'}]:[]};storage.sql.exec('INSERT OR IGNORE INTO visits(user,count) VALUES(?,0)',event.authorId);storage.sql.exec('UPDATE visits SET count=count+1 WHERE user=?',event.authorId);const count=storage.sql.exec('SELECT count FROM visits WHERE user=?',event.authorId).one().count;return {actions:[{type:'reply',response:{text:String(count)}}]};}";
    const report = await testFiles(source);
    assert(report.passed);
    const version: Version = {
      id: randomUUID(),
      createdAt: new Date().toISOString(),
      hash: digest(source),
      files: source,
      tests: report,
      artifact: report.artifact,
      runnerImage: image,
    };
    await f.broker.deploy(f.scope.ownerId, f.scope.projectId, version);
    await f.broker.deploy(f.other.ownerId, f.other.projectId, version);
    const id = await connect(f),
      binding = await bind(f);
    const plan = (await f.endpoint.call({
      method: "commands.plan",
      scope: f.scope,
      payload: binding,
    })) as { digest: string; root: string; topLevel?: boolean };
    await assert.rejects(
      f.endpoint.call({
        method: "commands.register",
        scope: f.scope,
        payload: { ...binding, digest: plan.digest, confirm: false },
      }),
    );
    assert.equal(f.sdk.clients[0].commandMutations, 0);
    await f.endpoint.call({
      method: "commands.register",
      scope: f.scope,
      payload: { ...binding, digest: plan.digest, confirm: true },
    });
    assert.equal(f.sdk.clients[0].commandMutations, 1);
    f.sdk.message(0, "1556799758314635901");
    await until(() => f.sdk.clients[0].sends.length === 1);
    assert.equal(
      (f.sdk.clients[0].sends[0] as { content: string }).content,
      "1",
    );
    await f.restart();
    assert.equal(
      f.sdk.clients.length,
      2,
      "startup restores only the selected ready identity with a usable binding",
    );
    await f.endpoint.call({
      method: "identity.readiness",
      scope: f.scope,
      payload: { identityId: id, guildId: guild, channelId: channel },
    });
    assert.equal(f.sdk.clients.length, 2);
    f.sdk.message(0, "1556799758314635902");
    f.sdk.message(1, "1556799758314635902");
    await until(() => f.sdk.clients[1].sends.length === 1);
    assert.equal(
      (f.sdk.clients[1].sends[0] as { content: string }).content,
      "2",
    );
    f.sdk.command(
      1,
      plan.topLevel ? "count" : plan.root,
      undefined,
      undefined,
      plan.topLevel,
    );
    await until(() => f.sdk.clients[1].edits.length === 1);
    assert.equal(f.sdk.clients[1].defers.length, 1);
    assert.equal(
      (f.sdk.clients[1].edits[0] as { content: string }).content,
      "3",
    );
    f.sdk.message(1, "1556799758314635903", "1556799758314635999");
    await until(() => f.sdk.clients[1].sends.length === 2);
    assert.equal(
      (f.sdk.clients[1].sends[1] as { content: string }).content,
      "1",
    );
    await f.endpoint.call({
      method: "selection.set",
      scope: f.other,
      payload: { identityId: id },
    });
    await bind(f, f.other, guild2, channel2);
    await f.broker.archive(f.scope.ownerId, f.scope.projectId);
    await f.endpoint.call({ method: "project.fence", scope: f.scope });
    assert.equal(f.sdk.clients[1].destroyed, 0);
    f.sdk.message(1, "1556799758314635904", user, guild2, channel2);
    await until(() => f.sdk.clients[1].sends.length === 3);
    assert.equal(
      (f.sdk.clients[1].sends[2] as { content: string }).content,
      "1",
    );
    assert.equal(
      f.broker.db
        .prepare(
          "SELECT json_extract(json,'$.status') status FROM byob_identities WHERE id=?",
        )
        .get(id)!.status,
      "ready",
    );
    const { hashText } = await import("../server/engine.ts"),
      key = hashText(JSON.stringify([f.scope.ownerId, f.scope.projectId]));
    const state = new DatabaseSync(join(f.root, "broker", key + ".sqlite"));
    assert.equal(state.prepare("SELECT count(*) n FROM outbox").get()!.n, 0);
    assert.equal(state.prepare("SELECT count(*) n FROM receipts").get()!.n, 4);
    state.close();
  } finally {
    await f.close();
  }
});
