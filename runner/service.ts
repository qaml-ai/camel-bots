import { privateFilePermissions } from "../server/private-file.ts";
import { readFileSync, lstatSync, statfsSync } from "node:fs";
import { Broker } from "./broker.ts";
import { GvisorExecutor } from "./gvisor.ts";
import { listenControl } from "./control.ts";
import { connectGateway } from "./gateway.ts";
import { GatewayRelay, listenGatewayRelay } from "./gateway-relay.ts";
import { RelayPolicy } from "./relay-policy.ts";
import { z } from "zod";
import { assertNoMaintenance } from "../scripts/maintenance.ts";
import { readLaunchApproval } from "../scripts/launch-config.ts";
import { serviceCredential } from "../server/service-credentials.ts";
import { Client } from "discord.js";
import {
  approvedPrivilegedIntents,
  discordGatewayIntents,
} from "../server/discord-intent-approval.ts";
import { readDiscordPlatformApproval } from "../server/discord-platform-rpc.ts";
import { createApprovedDiscordPlatform } from "./discord-platform-service.ts";
import { runtimeShutdown } from "./shutdown.ts";
assertNoMaintenance(process.env.MAINTENANCE_DIRECTORY);
if (process.env.RUNNER_APPROVED !== "true")
  throw Error("Runner service needs explicit operator approval");
const allowancePath =
  process.env.RUNNER_ALLOWANCES || "/etc/camel-bots/allowances.json";
const metadata = lstatSync(allowancePath);
if (!privateFilePermissions(allowancePath, metadata))
  throw Error("Allowance file must be private");
const executor = new GvisorExecutor(process.env.SANDBOX_IMAGE || "");
executor.preflight();
const launch =
  process.env.PRODUCT_MODE === "launch"
    ? readLaunchApproval(process.env.APP_LAUNCH_APPROVAL || "")
    : undefined;
const allowances = JSON.parse(readFileSync(allowancePath, "utf8"));
if (launch) {
  if (
    JSON.stringify(allowances) !== JSON.stringify(launch.routes) ||
    process.env.SANDBOX_IMAGE !== launch.sandboxImage
  )
    throw Error("Launch runner routes/image differ from approval");
  if (
    process.env.GATEWAY_MODE !== "discord" ||
    process.env.DISCORD_TOKEN ||
    process.env.DISCORD_SYSTEMD_CREDENTIAL !== "true" ||
    process.env.CAMELAI_API_KEY ||
    process.env.AWS_ACCESS_KEY_ID ||
    process.env.AWS_SECRET_ACCESS_KEY ||
    process.env.AWS_SESSION_TOKEN
  )
    throw Error(
      "Launch runner configuration differs from approved private Gateway identity",
    );
  process.env.DISCORD_TOKEN = serviceCredential("discord.token");
}
const broker = new Broker(
  process.env.RUNNER_DATA || "/var/lib/camel-bots-runner",
  executor,
  allowances,
  launch
    ? {
        serviceMode: launch.host.serviceMode,
        publicRehearsalUntil: launch.host.expiresAt,
        publicHosting: {
          slots: launch.enrollment.slots,
          expiresAt: launch.host.expiresAt,
        },
      }
    : {},
);
let disconnect = async () => {};
let server: Awaited<ReturnType<typeof listenControl>> | undefined;
let relay: GatewayRelay | undefined;
let relayServer: Awaited<ReturnType<typeof listenGatewayRelay>> | undefined;
let platform: ReturnType<typeof createApprovedDiscordPlatform> | undefined;
const stopServer = (input: typeof server) =>
  new Promise<void>((resolve, reject) => {
    if (!input) return resolve();
    input.close((error) => (error ? reject(error) : resolve()));
    input.closeIdleConnections();
  });
const closeRuntime = runtimeShutdown({
  beginDrain: () => broker.beginDrain(),
  stopControl: () => stopServer(server),
  disconnect: () => disconnect(),
  closeRelay: async () => {
    const stopped = stopServer(relayServer);
    try {
      await relay?.close();
    } finally {
      await stopped;
    }
  },
  closePlatform: async () => {
    await platform?.close();
  },
  closeBroker: () => broker.close(),
});
try {
  const platformApproval = process.env.DISCORD_PLATFORM_CONFIG
    ? readDiscordPlatformApproval(process.env.DISCORD_PLATFORM_CONFIG)
    : undefined;
  if (platformApproval && process.env.GATEWAY_MODE !== "discord")
    throw Error("Approved Discord platform requires its managed Gateway");
  if (process.env.GATEWAY_RELAY_CONFIG) {
    if (process.env.GATEWAY_MODE !== "disabled" || process.env.DISCORD_TOKEN)
      throw Error("Remote relay must be token-free");
    const path = process.env.GATEWAY_RELAY_CONFIG,
      stat = lstatSync(path);
    if (
      !path.startsWith("/run/") ||
      !stat.isFile() ||
      stat.size > 8192 ||
      (stat.mode & 0o077) !== 0 ||
      statfsSync(path).type !== 0x01021994
    )
      throw Error("Private transient relay configuration required");
    const config = z
      .object({ policy: RelayPolicy, key: z.string().regex(/^[a-f0-9]{64}$/) })
      .strict()
      .parse(JSON.parse(readFileSync(path, "utf8")));
    relay = new GatewayRelay(broker, config.policy, config.key);
    relayServer = await listenGatewayRelay(relay);
  }
  if (process.env.GATEWAY_MODE === "discord") {
    if (!process.env.DISCORD_TOKEN) throw Error("Gateway credential required");
    const client = platformApproval
      ? new Client({
          intents: discordGatewayIntents(
            false,
            approvedPrivilegedIntents(platformApproval.privilegedIntents, {
              identityId: platformApproval.managedIdentityId,
              applicationId: platformApproval.applicationId,
              credentialGeneration: platformApproval.credentialGeneration,
            }),
          ),
          rest: { timeout: 5000, retries: 0 },
        })
      : undefined;
    if (platformApproval && client) {
      platform = createApprovedDiscordPlatform(
        broker,
        platformApproval,
        client,
        {
          sandboxImage: process.env.SANDBOX_IMAGE || "",
          runnerSocket:
            process.env.RUNNER_SOCKET || "/run/camel-bots/runner.sock",
          applicationId: launch?.gatewayApplicationId,
        },
      );
      await platform.reconcile();
    }
    const disconnectGateway = await connectGateway(
      broker,
      process.env.DISCORD_TOKEN,
      client ? () => client : undefined,
      platformApproval?.botUserId ?? launch?.gatewayApplicationId,
      platform?.managedCapability,
    );
    disconnect = async () => {
      await platform?.drainCommands();
      await disconnectGateway();
    };
  } else if (process.env.GATEWAY_MODE !== "disabled")
    throw Error("Explicit gateway mode required");
  server = await listenControl(
    broker,
    process.env.RUNNER_SOCKET || "/run/camel-bots/runner.sock",
    platform,
  );
} catch {
  await closeRuntime().catch(() => {});
  throw Error("Runner startup failed; inspect configuration securely");
}
console.log(
  "Trusted Linux gVisor runner ready; gateway " +
    (process.env.GATEWAY_MODE === "discord"
      ? "managed by platform"
      : "disabled"),
);
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    void closeRuntime().then(
      () => process.exit(0),
      () => process.exit(1),
    );
  });
