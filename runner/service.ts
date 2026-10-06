import { readFileSync, statSync, lstatSync, statfsSync } from "node:fs";
import { Broker } from "./broker.ts";
import { GvisorExecutor } from "./gvisor.ts";
import { listenControl } from "./control.ts";
import { connectGateway } from "./gateway.ts";
import { GatewayRelay, listenGatewayRelay } from "./gateway-relay.ts";
import { RelayPolicy } from "./relay-policy.ts";
import { z } from "zod";
import { assertNoMaintenance } from "../scripts/maintenance.ts";
assertNoMaintenance(process.env.MAINTENANCE_DIRECTORY);
if (process.env.RUNNER_APPROVED !== "true")
  throw Error("Runner service needs explicit operator approval");
const allowancePath =
  process.env.RUNNER_ALLOWANCES || "/etc/camel-bots/allowances.json";
const metadata = statSync(allowancePath);
if (!metadata.isFile() || (metadata.mode & 0o077) !== 0)
  throw Error("Allowance file must be private");
const executor = new GvisorExecutor(process.env.SANDBOX_IMAGE || "");
executor.preflight();
const broker = new Broker(
  process.env.RUNNER_DATA || "/var/lib/camel-bots-runner",
  executor,
  JSON.parse(readFileSync(allowancePath, "utf8")),
);
let disconnect = async () => {};
let server: Awaited<ReturnType<typeof listenControl>> | undefined;
let relay: GatewayRelay | undefined;
let relayServer: Awaited<ReturnType<typeof listenGatewayRelay>> | undefined;
try {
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
    disconnect = await connectGateway(broker, process.env.DISCORD_TOKEN);
  } else if (process.env.GATEWAY_MODE !== "disabled")
    throw Error("Explicit gateway mode required");
  server = await listenControl(
    broker,
    process.env.RUNNER_SOCKET || "/run/camel-bots/runner.sock",
  );
} catch {
  relayServer?.close();
  await relay?.close();
  await disconnect();
  await broker.close();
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
    server!.close(() => {
      void disconnect()
        .then(async () => {
          relayServer?.close();
          await relay?.close();
        })
        .then(() => broker.close())
        .then(() => process.exit(0));
    });
  });
