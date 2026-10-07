import { approvedPrivilegedIntents } from "../server/discord-intent-approval.ts";
import { Events, type Client } from "discord.js";
import { DiscordPlatformRuntime } from "./discord-platform-runtime.ts";
import type { Broker } from "./broker.ts";
import { EncryptedSqliteSecretBackend } from "../server/byob-vault.ts";
import { discordByobProvider } from "../server/byob-provider.ts";
import { DiscordPlatformApproval } from "../server/discord-platform-rpc.ts";
import { RoutingIdentity } from "../server/discord-capabilities.ts";
import { serviceCredential } from "../server/service-credentials.ts";
import { createDiscordProfileUpdater } from "./discord-profile.ts";

// Explicit production composition. Web has metadata RPC access only; the
// runner owns the live Client, identity ledger and encrypted credential store.
// No credential or private key is generated or discovered by this factory.
export function createApprovedDiscordPlatform(
  broker: Broker,
  raw: DiscordPlatformApproval,
  client: Client,
  host: { sandboxImage: string; runnerSocket: string; applicationId?: string },
  credential = serviceCredential,
) {
  const approval = DiscordPlatformApproval.parse(raw);
  if (
    approval.sandboxImage !== host.sandboxImage ||
    approval.runnerSocket !== host.runnerSocket ||
    (host.applicationId && approval.applicationId !== host.applicationId)
  )
    throw Error("Discord platform differs from approved runner");
  const identity = Object.freeze(
    RoutingIdentity.parse({
      identityId: approval.managedIdentityId,
      kind: "managed",
      applicationId: approval.applicationId,
      botUserId: approval.botUserId,
      credentialGeneration: approval.credentialGeneration,
      status: "ready",
    }),
  );
  let backend: EncryptedSqliteSecretBackend | undefined;
  if (approval.byob) {
    const privateKey = credential("discord-vault.key");
    if (!/^[a-f0-9]{64}$/.test(privateKey))
      throw Error("Approved private vault key required");
    const key = Buffer.from(privateKey, "hex");
    try {
      backend = new EncryptedSqliteSecretBackend(broker.db, key);
    } finally {
      key.fill(0);
    }
  }
  let available = client.isReady();
  let invalidCredential = false;
  let platform: DiscordPlatformRuntime | undefined;
  let readinessGeneration = 0;
  const readinessTasks = new Set<Promise<void>>();
  const ready = () => {
    const generation = ++readinessGeneration;
    available = !invalidCredential && client.isReady();
    if (!available || !platform?.hasManagedOngoingInstallations()) return;
    const task = platform.revalidateManagedInstallations().then(
      () => {
        if (generation === readinessGeneration)
          available = !invalidCredential && client.isReady();
      },
      () => {
        if (generation === readinessGeneration) available = false;
      },
    );
    readinessTasks.add(task);
    void task.finally(() => readinessTasks.delete(task));
  };
  const unavailable = () => {
    readinessGeneration++;
    available = false;
  };
  const revoked = () => {
    invalidCredential = true;
    available = false;
    platform?.revokeManagedCredential();
  };
  const disconnected = (event: { code?: number }) => {
    unavailable();
    if (event?.code === 4004) revoked();
  };
  const failed = (error: Error & { code?: unknown; status?: unknown }) => {
    if (error?.code === "TokenInvalid" || error?.status === 401) revoked();
  };
  client.on(Events.ClientReady, ready);
  client.on(Events.ShardReady, ready);
  client.on(Events.ShardResume, ready);
  client.on(Events.ShardDisconnect, disconnected);
  client.on(Events.Error, failed);
  client.on(Events.Invalidated, unavailable);
  const detach = () => {
    readinessGeneration++;
    available = false;
    client.off(Events.ClientReady, ready);
    client.off(Events.ShardReady, ready);
    client.off(Events.ShardResume, ready);
    client.off(Events.ShardDisconnect, disconnected);
    client.off(Events.Error, failed);
    client.off(Events.Invalidated, unavailable);
  };
  try {
    platform = new DiscordPlatformRuntime(broker, {
      reservedApplicationIds: [approval.applicationId],
      secretBackend: backend,
      provider: approval.byob
        ? { ...discordByobProvider(), profile: createDiscordProfileUpdater() }
        : undefined,
      commandsAllowed: approval.commands,
      privilegedEventApproval: (identity) =>
        approvedPrivilegedIntents(approval.privilegedIntents, identity),
      ongoingInstallations: approval.ongoingInstallations,
      bindingLeaseMs: approval.bindingLeaseSeconds * 1000,
      attachManagedGateway: false,
      managed: {
        client,
        startupIdentity: identity,
        currentIdentity: () => identity,
        available: () => available && client.isReady(),
      },
    });
    const close = platform.close.bind(platform);
    platform.close = async () => {
      detach();
      await Promise.allSettled([...readinessTasks]);
      await close();
    };
    if (client.isReady()) ready();
    return platform;
  } catch (error) {
    detach();
    backend?.close();
    throw error;
  }
}
