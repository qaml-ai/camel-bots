import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, Events, GatewayIntentBits } from "discord.js";
import { Broker } from "../runner/broker.ts";
import { createApprovedDiscordPlatform } from "../runner/discord-platform-service.ts";
import { DiscordPlatformApproval } from "../server/discord-platform-rpc.ts";
import { discordPlatformDropIn } from "../scripts/discord-platform-deployment.ts";
import { approval as launchApproval } from "./helpers/launch.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "approved-platform-")),
    scope = { ownerId: "synthetic-owner", projectId: randomUUID() },
    guildId = "1550000000000000004",
    channelId = "1550000000000000005",
    approval = DiscordPlatformApproval.parse({
      schemaVersion: 1,
      approved: true,
      managed: true,
      byob: false,
      commands: false,
      applicationId: "1556800379226951682",
      botUserId: "1556800379226951682",
      managedIdentityId: randomUUID(),
      sandboxImage: "sha256:" + "a".repeat(64),
      credentialGeneration: 1,
      runnerSocket: "/run/camel-bots/runner.sock",
    }),
    broker = new Broker(
      root,
      {
        kind: "test-only",
        image: approval.sandboxImage,
        execute: async () => {
          throw Error("Fixture cannot execute source");
        },
      },
      [
        {
          owner: scope.ownerId,
          bot: scope.projectId,
          guildId,
          channelIds: [channelId],
          expiresAt: new Date(Date.now() + 600000).toISOString(),
        },
      ],
    ),
    client = new Client({ intents: [] });
  Object.defineProperties(client, {
    isReady: { value: () => true },
    application: { value: { id: approval.applicationId } },
    user: { value: { id: approval.botUserId } },
  });
  return {
    root,
    broker,
    client,
    scope,
    approval,
    guildId,
    channelId,
    host: {
      sandboxImage: approval.sandboxImage,
      runnerSocket: approval.runnerSocket,
      applicationId: approval.applicationId,
    },
    async close() {
      await client.destroy();
      await this.broker.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("approved production factory uses one managed Client, fences disconnects and preserves only untouched legacy routes", async () => {
  const f = fixture();
  const platform = createApprovedDiscordPlatform(
    f.broker,
    f.approval,
    f.client,
    f.host,
    () => {
      throw Error("Managed-only must never request a vault key");
    },
  );
  try {
    assert.equal(
      f.client.listenerCount(Events.MessageCreate),
      0,
      "Gateway handler attaches once in connectGateway",
    );
    assert.equal(platform.features().byob, false);
    assert.equal(platform.features().commands, false);
    assert(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
    );
    f.client.emit(Events.ShardDisconnect, {} as any, 0);
    assert.equal(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
      false,
    );
    f.client.emit(Events.ShardResume, 0, 0);
    assert(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
    );
    await platform.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: f.approval.managedIdentityId },
    });
    assert.equal(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
      false,
    );
    f.broker.db.prepare("DELETE FROM discord_runtime_selections").run();
    assert.equal(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
      false,
    );
  } finally {
    await platform.close();
    assert.equal(f.client.listenerCount(Events.ShardResume), 0);
    await f.close();
  }
});

test("proven managed token revocation remains fenced across reconnect and requires a reviewed newer startup generation", async () => {
  const f = fixture();
  const platform = createApprovedDiscordPlatform(
    f.broker,
    f.approval,
    f.client,
    f.host,
  );
  try {
    assert(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
    );
    f.client.emit(Events.ShardDisconnect, { code: 4004 } as any, 0);
    f.client.emit(Events.ShardResume, 0, 0);
    assert.equal(
      platform.managedCapability!.legacyMessageAdmission(
        f.guildId,
        f.channelId,
      ),
      false,
    );
    await platform.close();
    const allowances = f.broker.allowances;
    await f.broker.close();
    f.broker = new Broker(
      f.root,
      {
        kind: "test-only",
        image: f.approval.sandboxImage,
        execute: async () => {
          throw Error("Fixture cannot execute source");
        },
      },
      allowances,
    );
    assert.throws(() =>
      createApprovedDiscordPlatform(f.broker, f.approval, f.client, f.host),
    );
    const rotated = createApprovedDiscordPlatform(
      f.broker,
      { ...f.approval, credentialGeneration: 2 },
      f.client,
      f.host,
    );
    try {
      assert(
        rotated.managedCapability!.legacyMessageAdmission(
          f.guildId,
          f.channelId,
        ),
      );
    } finally {
      await rotated.close();
    }
  } finally {
    await platform.close();
    await f.close();
  }
});

test("production composition rejects image, application, command approval and private vault key mismatches before feature activation", async () => {
  const f = fixture();
  try {
    for (const host of [
      { ...f.host, sandboxImage: "sha256:" + "b".repeat(64) },
      { ...f.host, applicationId: "1550000000000000009" },
    ])
      assert.throws(() =>
        createApprovedDiscordPlatform(f.broker, f.approval, f.client, host),
      );
    assert.throws(() =>
      createApprovedDiscordPlatform(
        f.broker,
        { ...f.approval, commands: true },
        f.client,
        f.host,
      ),
    );
    assert.throws(() =>
      createApprovedDiscordPlatform(
        f.broker,
        { ...f.approval, byob: true, vaultCredential: "discord-vault.key" },
        f.client,
        f.host,
        () => "invalid-synthetic-key",
      ),
    );
    assert.equal(f.client.listenerCount(Events.ShardResume), 0);
    assert.equal(
      f.broker.db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='byob_secret_blobs'",
        )
        .get(),
      undefined,
    );
  } finally {
    await f.close();
  }
});

test("stopped deployment drop-ins provide private vault credential only to runner and bind exact approved image/application", async () => {
  const a = launchApproval(),
    f = fixture();
  try {
    const byob = DiscordPlatformApproval.parse({
      ...f.approval,
      byob: true,
      vaultCredential: "discord-vault.key",
    });
    assert.match(
      discordPlatformDropIn("runner", byob, a),
      /LoadCredential=discord-vault.key:/,
    );
    assert.doesNotMatch(
      discordPlatformDropIn("web", byob, a),
      /discord-vault.key/,
    );
    assert.doesNotMatch(
      discordPlatformDropIn("runner", f.approval, a),
      /discord-vault.key/,
    );
    assert.throws(() =>
      discordPlatformDropIn(
        "runner",
        { ...byob, sandboxImage: "sha256:" + "b".repeat(64) },
        a,
      ),
    );
  } finally {
    await f.close();
  }
});

test("reviewed factory intent evidence is separate from actual connected bits and preserves legacy defaults", async () => {
  const f = fixture();
  const approval = DiscordPlatformApproval.parse({
    ...f.approval,
    privilegedIntents: [
      {
        applicationId: f.approval.applicationId,
        identityId: f.approval.managedIdentityId,
        credentialGeneration: 1,
        discordApproved: true,
        operatorApproved: true,
        evidence: "review:synthetic-intents",
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        guildMembers: true,
        messageContent: true,
      },
    ],
  });
  const platform = createApprovedDiscordPlatform(
    f.broker,
    approval,
    f.client,
    f.host,
    () => {
      throw Error("No credential access in managed fixture");
    },
  );
  try {
    await platform.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: approval.managedIdentityId },
    });
    const approvalOnly = (await platform.call({
      method: "binding.list",
      scope: f.scope,
    })) as any;
    assert.equal(approvalOnly.capabilities.memberJoins.available, false);
    assert.equal(approvalOnly.capabilities.nonMentionMessages.available, false);
    f.client.options.intents = f.client.options.intents.add(
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMessageReactions,
    );
    const connected = (await platform.call({
      method: "binding.list",
      scope: f.scope,
    })) as any;
    assert.equal(connected.capabilities.memberJoins.available, true);
    assert.equal(connected.capabilities.nonMentionMessages.available, true);
    assert.equal(connected.capabilities.reactions.available, true);
  } finally {
    await platform.close();
    await f.close();
  }
});
