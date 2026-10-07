import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  OngoingInstallationPolicy,
  OngoingInstallationPolicies,
} from "../server/discord-installation-policy.ts";
import { DiscordInstallations } from "../runner/discord-installations.ts";
import {
  fixture,
  guild,
  channel,
  manifest,
  commandId,
} from "./helpers/managed-discord.ts";
import { EventSubscriptions } from "../server/discord-capabilities.ts";
import {
  trustedPlatformFixture,
  until,
} from "./helpers/trusted-discord-runtime.ts";

function setup() {
  const f = fixture();
  let policies = [
    OngoingInstallationPolicy.parse({
      policyId: randomUUID(),
      approved: true,
      ongoing: true,
      evidence: "review:ongoing-synthetic",
      humanRevocationPolicy: "manual-revoke-or-policy-remove",
      scope: f.scope,
      identity: f.identity(),
      guildId: guild,
      channelIds: [channel],
      alias: "dice",
      defaultMessages: true,
      events: EventSubscriptions.parse({}),
    }),
  ];
  let expiresAt = f.now() + 240000;
  let ledger = new DiscordInstallations(f.db, () => policies, f.now);
  f.authority.installationCreated = (b) =>
    ledger.issue(b, f.identity(), expiresAt);
  f.authority.installationGranted = (b) => ledger.granted(b, f.identity());
  f.authority.installationRevoked = (b) => ledger.revoke(b);
  f.authority.installationFenced = (scope) => ledger.fence(scope);
  return {
    f,
    get ledger() {
      return ledger;
    },
    get policies() {
      return policies;
    },
    setPolicies(p: typeof policies) {
      policies = p;
    },
    setProofExpiry(n: number) {
      expiresAt = n;
    },
    restart() {
      f.restart();
      ledger = new DiscordInstallations(f.db, () => policies, f.now);
    },
  };
}

test("ongoing installation requires explicit policy and fresh initial proof, then survives proof expiry, release changes and restart", async () => {
  const { f, ...s } = setup();
  try {
    const b = await f.bind(f.scope, { alias: "dice" });
    assert.equal(b.expiresAt, null);
    assert(b.installationId);
    const p = f.routing.planCommands(
      f.scope,
      b.bindingId,
      manifest,
      "a".repeat(64),
    );
    await f.routing.registerCommands(
      f.scope,
      b.bindingId,
      p.digest,
      async () => ({ commandId }),
    );
    f.advance(86400000 * 30);
    assert.equal(f.routing.binding(f.scope, b.bindingId).expiresAt, null);
    s.restart();
    assert.equal(
      f.routing.binding(f.scope, b.bindingId).installationId,
      b.installationId,
    );
    f.setRelease("b".repeat(64));
    assert.equal(
      f.routing.planCommands(f.scope, b.bindingId, manifest, "b".repeat(64))
        .commandId,
      commandId,
    );
    await f.routing.assertCommandMutation(f.scope, b.bindingId, "b".repeat(64));
    f.setPermissions("0");
    await assert.rejects(
      f.routing.assertCommandMutation(f.scope, b.bindingId, "b".repeat(64)),
      /permissions denied/,
    );
  } finally {
    f.close();
  }
});

test("default-off policy preserves bounded bindings and stale human proof cannot create a durable grant", async () => {
  const s = setup(),
    { f } = s;
  try {
    s.setPolicies([]);
    const bounded = await f.bind(f.scope, { alias: "ordinary" });
    assert.equal(typeof bounded.expiresAt, "number");
    assert.equal(bounded.installationId, undefined);
    assert.deepEqual(OngoingInstallationPolicies.parse(undefined), []);
    f.routing.revokeBinding(f.scope, bounded.bindingId);
    const proposed = OngoingInstallationPolicy.parse({
      policyId: randomUUID(),
      approved: true,
      ongoing: true,
      evidence: "review:expired",
      humanRevocationPolicy: "manual-revoke-or-policy-remove",
      scope: f.scope,
      identity: f.identity(),
      guildId: guild,
      channelIds: [channel],
      alias: "dice",
      defaultMessages: false,
      events: {},
    });
    s.setPolicies([proposed]);
    s.setProofExpiry(f.now());
    await assert.rejects(
      f.bind(f.scope, { alias: "dice", defaultMessages: false }),
      /Fresh initial/,
    );
    assert.equal(
      (
        f.db
          .prepare("SELECT count(*) n FROM discord_installation_grants")
          .get() as any
      ).n,
      0,
    );
    assert.equal(
      (f.db.prepare("SELECT count(*) n FROM discord_bindings").get() as any).n,
      1,
      "binding/grant transaction rolls back atomically",
    );
  } finally {
    f.close();
  }
});

test("grant pins owner, project, complete identity including bot ID, generation, channels, alias and opt-ins", async () => {
  const s = setup(),
    { f } = s;
  try {
    const b = await f.bind(f.scope, { alias: "dice" });
    for (const changed of [
      { ...b, ownerId: f.other.ownerId },
      { ...b, projectId: f.other.projectId },
      { ...b, channelIds: ["1556799758314635999"] },
      { ...b, alias: "other" },
      { ...b, events: EventSubscriptions.parse({ buttons: true }) },
    ])
      assert.equal(s.ledger.granted(changed, f.identity()), false);
    assert.equal(
      s.ledger.granted(b, {
        ...f.identity(),
        botUserId: "1556799758314635999",
      }),
      false,
    );
    assert.equal(s.ledger.granted(b, { ...f.identity(), kind: "byob" }), false);
    f.rotate();
    assert.equal(f.routing.bindingUsable(f.scope, b.bindingId), false);
    assert.equal(s.ledger.granted(b, f.identity()), false);
  } finally {
    f.close();
  }
});

test("disconnect, policy removal and project deletion revoke durably; readding the same policy cannot silently regrant", async () => {
  for (const change of ["disconnect", "policy", "delete"]) {
    const s = setup(),
      { f } = s;
    try {
      const b = await f.bind(f.scope, { alias: "dice" }),
        policies = s.policies;
      if (change === "disconnect")
        f.routing.revokeBinding(f.scope, b.bindingId);
      if (change === "delete") f.deleteProject();
      if (change === "policy") {
        s.setPolicies([]);
        assert.equal(f.routing.bindingUsable(f.scope, b.bindingId), false);
        s.setPolicies(policies);
      }
      assert.equal(f.routing.bindingUsable(f.scope, b.bindingId), false);
      assert.equal(
        (
          f.db
            .prepare(
              "SELECT json_extract(json,'$.state') state FROM discord_installation_grants",
            )
            .get() as any
        ).state,
        "revoked",
      );
      if (change !== "delete") {
        f.routing.revokeBinding(f.scope, b.bindingId);
        await assert.rejects(
          f.bind(f.scope, { alias: "dice" }),
          /already consumed/,
        );
      }
    } finally {
      f.close();
    }
  }
});

test("ongoing grant does not clear unknown command effects or authorize stale receipt tenants", async () => {
  const s = setup(),
    { f } = s;
  try {
    const b = await f.bind(f.scope, { alias: "dice" });
    const p = f.routing.planCommands(
      f.scope,
      b.bindingId,
      manifest,
      "a".repeat(64),
    );
    await assert.rejects(
      f.routing.registerCommands(f.scope, b.bindingId, p.digest, async () => {
        throw Error("unknown");
      }),
      /uncertain/,
    );
    f.advance(900000);
    s.restart();
    f.setRelease("b".repeat(64));
    assert.throws(
      () =>
        f.routing.planCommands(f.scope, b.bindingId, manifest, "b".repeat(64)),
      /reconciliation required/,
    );
    assert.throws(
      () =>
        f.routing.recordRootCommandId(
          f.other,
          b.bindingId,
          p.digest,
          commandId,
        ),
      /receipt denied/,
    );
  } finally {
    f.close();
  }
});

test("trusted runtime consumes fresh proof once; ongoing publish and reconnect use durable grant plus fresh SDK permission reads", async () => {
  const policies: ReturnType<typeof OngoingInstallationPolicy.parse>[] = [];
  let clock = Date.now();
  const f = await trustedPlatformFixture({
    configure: (base, broker) => {
      // Synthetic authoritative release metadata; no generated execution or activation.
      broker.capabilityRelease = (scope) =>
        broker.capabilityProjectActive(scope)
          ? { hash: "a".repeat(64), manifest }
          : null;
      return {
        ...base,
        commandsAllowed: true,
        ongoingInstallations: policies,
        bindingLeaseMs: 300000,
        now: () => clock,
      };
    },
  });
  try {
    const connected = (await f.platform.call({
      method: "identity.connect",
      scope: f.scope,
      payload: {
        applicationId: "1556799758314635330",
        token: "synthetic-ongoing-installation-fixture",
        consent: true,
      },
    })) as any;
    await f.platform.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: connected.identityId },
    });
    const identity = f.platform.selectionGet(f.scope).identity!;
    policies.push(
      OngoingInstallationPolicy.parse({
        policyId: randomUUID(),
        approved: true,
        ongoing: true,
        evidence: "review:runtime-ongoing",
        humanRevocationPolicy: "manual-revoke-or-policy-remove",
        scope: f.scope,
        identity,
        guildId: guild,
        channelIds: [channel],
        alias: "dice",
        defaultMessages: true,
        events: {},
      }),
    );
    await f.platform.call({
      method: "guild.authorize",
      scope: f.scope,
      payload: {
        identity,
        guildId: guild,
        channelIds: [channel],
        expiresAt: clock + 240000,
      },
    });
    const proof = await f.platform.call({
      method: "binding.proof",
      scope: f.scope,
      payload: {
        guildId: guild,
        channelIds: [channel],
        alias: "dice",
        defaultMessages: true,
      },
    });
    const b = (await f.platform.call({
      method: "binding.bind",
      scope: f.scope,
      payload: proof,
    })) as any;
    clock += 900000;
    f.broker.db
      .prepare("DELETE FROM discord_runtime_guild_authorizations")
      .run();
    assert.equal(
      (
        (await f.platform.call({
          method: "binding.list",
          scope: f.scope,
        })) as any
      ).bindings[0].expiresAt,
      null,
    );
    f.platform.publishCommands(f.scope, "a".repeat(64));
    await until(() => f.platform.commandStatus(f.scope)?.state !== "pending");
    assert.equal(f.platform.commandStatus(f.scope)?.state, "ready");
    assert.equal(f.sdk.clients[0].commandMutations, 1);
    await f.restart();
    assert.equal(f.sdk.clients.length, 2);
    assert(f.sdk.clients[1].permissionReads > 0);
    assert.equal(f.platform.commandStatus(f.scope)?.state, "ready");
    await f.platform.call({
      method: "binding.disconnect",
      scope: f.scope,
      payload: b,
    });
    assert.equal(
      (
        (await f.platform.call({
          method: "binding.list",
          scope: f.scope,
        })) as any
      ).bindings[0].usable,
      false,
    );
  } finally {
    await f.close();
  }
});

test("one shared managed installation losing permissions cannot disable a second tenant on the same Client", async () => {
  const { Client, Events, GatewayIntentBits, ChannelType } =
    await import("discord.js");
  const { Broker } = await import("../runner/broker.ts");
  const { createApprovedDiscordPlatform } =
    await import("../runner/discord-platform-service.ts");
  const { DiscordPlatformApproval } =
    await import("../server/discord-platform-rpc.ts");
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "ongoing-managed-tenants-"));
  const scopes = [
    { ownerId: "owner-a", projectId: randomUUID() },
    { ownerId: "owner-b", projectId: randomUUID() },
  ];
  const identity = {
    identityId: randomUUID(),
    kind: "managed" as const,
    applicationId: "1556799758314635330",
    botUserId: "1556799758314635330",
    credentialGeneration: 1,
    status: "ready" as const,
  };
  const guilds = [guild, "1556799757756661771"],
    channels = [channel, "1556799758314635328"];
  const policies = scopes.map((scope, index) =>
    OngoingInstallationPolicy.parse({
      policyId: randomUUID(),
      approved: true,
      ongoing: true,
      evidence: "review:shared-tenant",
      humanRevocationPolicy: "manual-revoke-or-policy-remove",
      scope,
      identity,
      guildId: guilds[index],
      channelIds: [channels[index]],
      alias: index ? "second" : "first",
      defaultMessages: true,
      events: {},
    }),
  );
  const approval = DiscordPlatformApproval.parse({
    schemaVersion: 1,
    approved: true,
    managed: true,
    byob: false,
    commands: false,
    applicationId: identity.applicationId,
    botUserId: identity.botUserId,
    managedIdentityId: identity.identityId,
    sandboxImage: "sha256:" + "a".repeat(64),
    credentialGeneration: 1,
    runnerSocket: "/run/camel-bots/runner.sock",
    ongoingInstallations: policies,
  });
  const broker = new Broker(
    root,
    {
      kind: "test-only",
      image: approval.sandboxImage,
      execute: async () => {
        throw Error("No generated execution in this test");
      },
    },
    scopes.map((scope, index) => ({
      owner: scope.ownerId,
      bot: scope.projectId,
      guildId: guilds[index],
      channelIds: [channels[index]],
      expiresAt: null,
    })),
    { serviceMode: "ongoing" },
  );
  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessageReactions,
    ],
  });
  let firstPermissions = 3072n;
  Object.defineProperties(client, {
    user: { value: { id: identity.botUserId } },
    application: { value: { id: identity.applicationId } },
    isReady: { value: () => true },
  });
  client.channels.fetch = async (id) => {
    const index = channels.indexOf(id as string);
    if (index < 0) throw Error("Unknown channel");
    return {
      id,
      type: ChannelType.GuildText,
      guildId: guilds[index],
      guild: {
        id: guilds[index],
        members: { fetchMe: async () => ({ id: identity.botUserId }) },
      },
      permissionsFor: () => ({ bitfield: index ? 3072n : firstPermissions }),
    } as never;
  };
  const platform = createApprovedDiscordPlatform(
    broker,
    approval,
    client,
    {
      sandboxImage: approval.sandboxImage,
      runnerSocket: approval.runnerSocket,
    },
    () => {
      throw Error("No credential reads");
    },
  );
  try {
    for (let index = 0; index < 2; index++) {
      const scope = scopes[index];
      await platform.call({
        method: "selection.set",
        scope,
        payload: { identityId: identity.identityId },
      });
      await platform.call({
        method: "guild.authorize",
        scope,
        payload: {
          identity,
          guildId: guilds[index],
          channelIds: [channels[index]],
          expiresAt: Date.now() + 240000,
        },
      });
      const proof = await platform.call({
        method: "binding.proof",
        scope,
        payload: {
          guildId: guilds[index],
          channelIds: [channels[index]],
          alias: index ? "second" : "first",
          defaultMessages: true,
        },
      });
      await platform.call({ method: "binding.bind", scope, payload: proof });
    }
    firstPermissions = 0n;
    client.emit(Events.ShardResume, 0, 0);
    await new Promise((resolve) => setImmediate(resolve));
    const first = (await platform.call({
      method: "binding.list",
      scope: scopes[0],
    })) as any;
    const second = (await platform.call({
      method: "binding.list",
      scope: scopes[1],
    })) as any;
    assert.equal(first.bindings[0].usable, false);
    assert.equal(second.bindings[0].usable, true);
    assert.equal(
      second.capabilities.reactions.available,
      true,
      "shared transport remains available to the other tenant",
    );
    firstPermissions = 3072n;
    client.emit(Events.ShardResume, 0, 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(
      (
        (await platform.call({
          method: "binding.list",
          scope: scopes[0],
        })) as any
      ).bindings[0].usable,
      true,
    );
  } finally {
    await platform.close();
    await client.destroy();
    await broker.close();
    rmSync(root, { recursive: true, force: true });
  }
});
