// Authorized one-shot validation entry point. No AWS SDK or token handoff exists here.
import { readSync } from "node:fs";
import { z } from "zod";
import { Client, Events } from "discord.js";
import { connectGateway } from "./gateway.ts";
import { RemoteGatewayBroker } from "./gateway-client.ts";
import { RelayPolicy, active } from "./relay-policy.ts";
if (process.env.LIVE_DISCORD_APPROVED !== "true" || !process.env.DISCORD_TOKEN)
  throw Error("Explicit live gateway approval and local credential required");
const Input = z
  .object({
    policy: RelayPolicy,
    key: z.string().regex(/^[a-f0-9]{64}$/),
    url: z.string(),
    ledgerPath: z.string().min(1),
  })
  .strict();
let input: z.infer<typeof Input>;
let raw = Buffer.alloc(0);
try {
  for (;;) {
    const part = Buffer.alloc(1024),
      n = readSync(0, part, 0, part.length, null);
    if (!n) break;
    raw = Buffer.concat([raw, part.subarray(0, n)]);
    if (raw.length > 8192) throw Error("Private session input limit");
  }
  input = Input.parse(JSON.parse(raw.toString()));
} catch {
  throw Error("Private gateway session configuration invalid");
} finally {
  raw.fill(0);
}
active(input.policy);
const remote = new RemoteGatewayBroker(
  input.policy,
  input.key,
  input.url,
  input.ledgerPath,
);
await remote.remoteStatus();
let stop: (() => Promise<void>) | undefined,
  closing = false;
const close = async () => {
  if (closing) return;
  closing = true;
  await stop?.();
  await remote.close();
  process.exit(0);
};
const expiry = setTimeout(
  () => void close(),
  Math.max(1, Date.parse(input.policy.expiresAt) - Date.now()),
);
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => void close());
try {
  stop = await connectGateway(remote, process.env.DISCORD_TOKEN, (options) => {
    const client = new Client(options);
    client.once(Events.ClientReady, () => {
      void (async () => {
        const channel = await client.channels.fetch(input.policy.channelIds[0]);
        if (
          !channel ||
          !("guildId" in channel) ||
          channel.guildId !== input.policy.guildId ||
          !channel.isTextBased() ||
          !client.user
        )
          throw Error("Route denied");
        active(input.policy);
        console.log(
          JSON.stringify({
            ready: true,
            mention: `<@${client.user.id}> ${input.policy.marker}`,
            guildId: input.policy.guildId,
            channelId: input.policy.channelIds[0],
            expiresAt: input.policy.expiresAt,
            expiresCentral: new Date(input.policy.expiresAt).toLocaleString(
              "en-US",
              { timeZone: "America/Chicago" },
            ),
          }),
        );
      })().catch(() => void close());
    });
    return client;
  });
  const monitor = setInterval(() => {
    if (["sent", "uncertain"].includes(remote.status().phase)) {
      clearInterval(monitor);
      console.log(JSON.stringify({ completed: true, ...remote.status() }));
      void close();
    }
  }, 250);
  monitor.unref();
} catch {
  clearTimeout(expiry);
  await stop?.();
  await remote.close();
  throw Error("Local gateway validation startup failed");
}
