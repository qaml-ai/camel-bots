import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { GatewayIntentBits } from "discord.js";
import {
  PrivilegedIntentApproval,
  approvedPrivilegedIntents,
  discordGatewayIntents,
} from "../server/discord-intent-approval.ts";
import { DiscordPlatformApproval } from "../server/discord-platform-rpc.ts";
import {
  eventCapabilityStatus,
  unavailableEventSupport,
} from "../server/discord-event-support.ts";
import { trustedPlatformFixture } from "./helpers/trusted-discord-runtime.ts";
import { guild, channel } from "./helpers/managed-discord.ts";
const identity = {
  identityId: randomUUID(),
  applicationId: "1556799758314635330",
  credentialGeneration: 1,
  botUserId: "1556799758314635330",
  kind: "byob" as const,
  status: "ready" as const,
};
const reviewed = PrivilegedIntentApproval.parse({
  ...(({ identityId, applicationId, credentialGeneration }) => ({
    identityId,
    applicationId,
    credentialGeneration,
  }))(identity),
  discordApproved: true,
  operatorApproved: true,
  evidence: "review:discord-intents-fixture",
  expiresAt: "2026-12-01T00:00:00Z",
  guildMembers: true,
  messageContent: true,
});

test("legacy approvals request nonprivileged reactions, privileged intents require exact reviewed evidence and unexpired identity generation", () => {
  const raw = {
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
  };
  assert.deepEqual(DiscordPlatformApproval.parse(raw).privilegedIntents, []);
  const defaults = discordGatewayIntents(false);
  assert(defaults.includes(GatewayIntentBits.GuildMessageReactions));
  assert(!defaults.includes(GatewayIntentBits.GuildMembers));
  assert(!defaults.includes(GatewayIntentBits.MessageContent));
  assert(!defaults.includes(GatewayIntentBits.DirectMessages));
  for (const change of [
    { discordApproved: false },
    { operatorApproved: false },
    { evidence: "" },
    { unexpected: true },
  ])
    assert(
      !PrivilegedIntentApproval.safeParse({ ...reviewed, ...change }).success,
    );
  const now = Date.parse("2026-10-07T00:00:00Z");
  assert.deepEqual(approvedPrivilegedIntents([reviewed], identity, now), {
    guildMembers: true,
    messageContent: true,
  });
  for (const changed of [
    { ...identity, identityId: randomUUID() },
    { ...identity, applicationId: "1556799758314635999" },
    { ...identity, credentialGeneration: 2 },
  ])
    assert.deepEqual(approvedPrivilegedIntents([reviewed], changed, now), {
      guildMembers: false,
      messageContent: false,
    });
  assert.deepEqual(
    approvedPrivilegedIntents(
      [reviewed],
      identity,
      Date.parse(reviewed.expiresAt),
    ),
    { guildMembers: false, messageContent: false },
  );
  assert(
    !DiscordPlatformApproval.safeParse({
      ...raw,
      privilegedIntents: [reviewed, reviewed],
    }).success,
  );
});

test("approval does not imply connected privileged intents and connected intents do not imply approval", () => {
  const approvalOnly = eventCapabilityStatus(identity, {
    ...unavailableEventSupport,
    guildMembersApproved: true,
    messageContentApproved: true,
  });
  assert.equal(approvalOnly.memberJoins.available, false);
  assert.equal(approvalOnly.nonMentionMessages.available, false);
  const connectedOnly = eventCapabilityStatus(identity, {
    ...unavailableEventSupport,
    guildMembersIntent: true,
    messageContentIntent: true,
  });
  assert.equal(connectedOnly.memberJoins.available, false);
  assert.equal(connectedOnly.nonMentionMessages.available, false);
});

test("trusted BYOB adapter requests reviewed intent bits and restores only already-selected usable identities after restart", async () => {
  let approval = true;
  const f = await trustedPlatformFixture({
    configure: (base) => ({
      ...base,
      privilegedEventApproval: () => ({
        guildMembers: approval,
        messageContent: approval,
      }),
    }),
  });
  try {
    const connected = (await f.platform.call({
      method: "identity.connect",
      scope: f.scope,
      payload: {
        applicationId: identity.applicationId,
        token: "synthetic-intent-test",
        consent: true,
      },
    })) as any;
    await f.platform.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: connected.identityId },
    });
    const selected = f.platform.selectionGet(f.scope).identity!;
    const intents = f.sdk.clients[0].client.options.intents;
    assert(intents.has(GatewayIntentBits.GuildMembers));
    assert(intents.has(GatewayIntentBits.MessageContent));
    await f.platform.call({
      method: "guild.authorize",
      scope: f.scope,
      payload: {
        identity: selected,
        guildId: guild,
        channelIds: [channel],
        expiresAt: Date.now() + 240000,
      },
    });
    const proof = await f.platform.call({
      method: "binding.proof",
      scope: f.scope,
      payload: {
        guildId: guild,
        channelIds: [channel],
        defaultMessages: true,
        events: { memberJoins: true, nonMentionMessages: true },
      },
    });
    await f.platform.call({
      method: "binding.bind",
      scope: f.scope,
      payload: proof,
    });
    approval = false;
    const listed = (await f.platform.call({
      method: "binding.list",
      scope: f.scope,
    })) as any;
    assert.equal(listed.capabilities.memberJoins.available, false);
    assert.equal(listed.capabilities.nonMentionMessages.available, false);
    await f.restart();
    assert.equal(f.sdk.clients.length, 2);
    assert(
      !f.sdk.clients[1].client.options.intents.has(
        GatewayIntentBits.GuildMembers,
      ),
    );
    const restored = (await f.platform.call({
      method: "identity.readiness",
      scope: f.scope,
      payload: {
        identityId: connected.identityId,
        guildId: guild,
        channelId: channel,
      },
    })) as any;
    assert.equal(restored.gatewayReady, true);
    assert.equal(
      f.sdk.clients.length,
      2,
      "readiness reuses the restored transport",
    );
  } finally {
    await f.close();
  }
});

test("restart does not restore a selected identity without a usable binding", async () => {
  const f = await trustedPlatformFixture();
  try {
    const connected = (await f.platform.call({
      method: "identity.connect",
      scope: f.scope,
      payload: {
        applicationId: identity.applicationId,
        token: "synthetic-no-binding",
        consent: true,
      },
    })) as any;
    await f.platform.call({
      method: "selection.set",
      scope: f.scope,
      payload: { identityId: connected.identityId },
    });
    await f.restart();
    assert.equal(f.sdk.clients.length, 1);
    assert.equal(f.sdk.clients[0].destroyed, 1);
    const selection = f.platform.selectionGet(f.scope);
    assert.equal(
      selection.identity!.credentialGeneration,
      1,
      "durable identity is retained without claiming transport readiness",
    );
  } finally {
    await f.close();
  }
});
