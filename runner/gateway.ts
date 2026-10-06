import { Client, Events, GatewayIntentBits } from "discord.js";
import type { Allowance } from "./broker.ts";
import type { BotEvent } from "../server/domain.ts";
export interface GatewayBroker {
  readonly allowances: readonly Allowance[];
  setGatewayConnected(connected?: boolean): void;
  normalizeEvent?(
    event: BotEvent,
    authorId: string,
    botUserId: string,
  ): BotEvent | undefined;
  dispatch(
    owner: string,
    bot: string,
    guild: string,
    event: BotEvent,
  ): Promise<unknown>;
  drain(
    owner: string,
    bot: string,
    send: (channel: string, text: string, nonce: string) => Promise<void>,
  ): Promise<void>;
}
export async function connectGateway(
  broker: GatewayBroker,
  token: string,
  createClient = (options: ConstructorParameters<typeof Client>[0]) =>
    new Client(options),
) {
  const client = createClient({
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
            if (closing || !ready || Date.parse(a.expiresAt) <= Date.now())
              throw Error("Discord delivery window closed");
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
  client.on(Events.ShardResume, () => {
    ready = true;
    broker.setGatewayConnected();
    void drain();
  });
  client.on(Events.MessageCreate, (message) => {
    if (
      closing ||
      !ready ||
      !client.user ||
      message.author.bot ||
      !message.guildId ||
      !message.mentions.has(client.user, {
        ignoreEveryone: true,
        ignoreRoles: true,
        ignoreRepliedUser: true,
      })
    )
      return;
    const a = broker.allowances.find(
      (a) =>
        a.guildId === message.guildId &&
        a.channelIds.includes(message.channelId),
    );
    if (!a) return;
    const event: BotEvent = {
      version: 1,
      kind: "discord.message",
      guildId: message.guildId!,
      id: message.id,
      channelId: message.channelId,
      author: message.author.username,
      text: message.content.slice(0, 4000),
      mentioned: true,
    };
    const normalized = broker.normalizeEvent
      ? broker.normalizeEvent(event, message.author.id, client.user.id)
      : event;
    if (!normalized) return;
    void broker
      .dispatch(a.owner, a.bot, message.guildId, normalized)
      .then(drain)
      .catch(() => {});
  });
  // Never pass Discord errors (which can contain request metadata) to logs.
  client.on(Events.Error, () => {});
  try {
    await client.login(token);
  } catch {
    await client.destroy().catch(() => {});
    throw Error("Discord gateway login failed");
  }
  const timer = setInterval(() => void drain(), 5000);
  timer.unref();
  return async () => {
    closing = true;
    clearInterval(timer);
    ready = false;
    broker.setGatewayConnected(false);
    await client.destroy();
  };
}
