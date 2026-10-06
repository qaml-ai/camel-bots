import { readFileSync, statSync } from "node:fs";
import { Broker } from "./broker.ts";
import { GvisorExecutor } from "./gvisor.ts";
import { listenControl } from "./control.ts";
import { connectGateway } from "./gateway.ts";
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
try {
  if (process.env.GATEWAY_MODE === "discord") {
    if (!process.env.DISCORD_TOKEN) throw Error("Gateway credential required");
    disconnect = await connectGateway(broker, process.env.DISCORD_TOKEN);
    broker.setGatewayConnected();
  } else if (process.env.GATEWAY_MODE !== "disabled")
    throw Error("Explicit gateway mode required");
  server = await listenControl(
    broker,
    process.env.RUNNER_SOCKET || "/run/camel-bots/runner.sock",
  );
} catch {
  await disconnect();
  await broker.close();
  throw Error("Runner startup failed; inspect configuration securely");
}
console.log(
  "Trusted Linux gVisor runner ready; gateway " +
    (process.env.GATEWAY_MODE === "discord" ? "connected" : "disabled"),
);
let closing = false;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    server!.close(() => {
      void disconnect()
        .then(() => broker.close())
        .then(() => process.exit(0));
    });
  });
