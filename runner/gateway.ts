import { Client, Events, GatewayIntentBits } from "discord.js";
import { type Broker } from "./broker.ts";
export async function connectGateway(broker: Broker, token: string) {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    rest: { timeout: 5000, retries: 0 },
  });
  let ready = false,
    closing = false,
    draining = false;
  const drain = async () => {
    if (!ready || closing || draining) return;
    draining = true;
    try {
      for (const a of broker.allowances)
        await broker
          .drain(a.owner, a.bot, async (id, text, nonce) => {
            const channel = await client.channels.fetch(id);
            if (
              !channel ||
              !("guildId" in channel) ||
              channel.guildId !== a.guildId ||
              !channel.isTextBased() ||
              !("send" in channel)
            )
              throw Error("Discord route denied");
            await channel.send({
              content: text,
              allowedMentions: { parse: [] },
              nonce,
              enforceNonce: true,
            });
          })
          .catch(() => {});
    } finally {
      draining = false;
    }
  };
  client.once(Events.ClientReady, () => {
    ready = true;
    broker.setGatewayConnected();
    void drain();
  });
  client.on(Events.ShardDisconnect, () => {
    ready = false;
    broker.setGatewayConnected(false);
  });
  client.on(Events.ShardReady, () => {
    ready = true;
    broker.setGatewayConnected();
    void drain();
  });
  client.on(Events.MessageCreate, (message) => {
    if (
      closing ||
      message.author.bot ||
      !message.guildId ||
      !message.mentions.has(client.user!)
    )
      return;
    const a = broker.allowances.find(
      (a) =>
        a.guildId === message.guildId &&
        a.channelIds.includes(message.channelId),
    );
    if (!a) return;
    void broker
      .dispatch(a.owner, a.bot, message.guildId, {
        id: message.id,
        channelId: message.channelId,
        author: message.author.username,
        text: message.content.slice(0, 4000),
        mentioned: true,
      })
      .then(drain)
      .catch(() => {});
  });
  // Never pass Discord errors (which can contain request metadata) to logs.
  client.on(Events.Error, () => {});
  try {
    await client.login(token);
  } catch {
    client.destroy();
    throw Error("Discord gateway login failed");
  }
  const timer = setInterval(() => void drain(), 5000);
  timer.unref();
  return async () => {
    closing = true;
    clearInterval(timer);
    client.destroy();
  };
}
