import { allowanceExpired } from "../scripts/host-config.ts";
import {
  Client,
  Events,
  GatewayIntentBits,
  ChannelType,
  PermissionFlagsBits,
} from "discord.js";
import type { Allowance } from "./broker.ts";
import type { BotEvent } from "../server/domain.ts";
import {
  attachCapabilityGateway,
  type CapabilityGateway,
} from "./discord-gateway.ts";
export interface GatewayBroker {
  readonly allowances: readonly Allowance[];
  setGatewayConnected(connected?: boolean): void;
  canDeliver?(owner: string, bot: string, channel: string): boolean;
  setEnrollmentVerifier?(
    verify?: (guild: string, channel: string) => Promise<void>,
  ): void;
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
  expectedApplicationId?: string,
  capability?: CapabilityGateway,
) {
  const client = createClient({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.GuildMessageReactions,
    ],
    rest: { timeout: 5000, retries: 0 },
  });
  let ready = false,
    closing = false,
    draining = false;
  const detachCapabilities = capability
    ? attachCapabilityGateway(client, capability, () => ready)
    : undefined;
  const admitted = new Set<Promise<unknown>>();
  let activeDrain: Promise<void> | undefined;
  broker.setEnrollmentVerifier?.(async (guild, id) => {
    if (
      !ready ||
      closing ||
      !client.user ||
      (expectedApplicationId && client.user.id !== expectedApplicationId)
    )
      throw Error("Discord Gateway is unavailable");
    const channel = await client.channels.fetch(id, { force: true });
    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      channel.guildId !== guild
    )
      throw Error("Discord server channel cannot be verified");
    const member = await channel.guild.members.fetchMe({ force: true });
    const permissions = channel.permissionsFor(member);
    if (
      !permissions?.has([
        PermissionFlagsBits.ViewChannel,
        PermissionFlagsBits.SendMessages,
      ]) ||
      !ready ||
      closing
    )
      throw Error(
        "Platform bot needs permission to view and send in this channel",
      );
  });
  const drainOnce = async () => {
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
            if (
              !ready ||
              allowanceExpired(a) ||
              broker.canDeliver?.(a.owner, a.bot, id) === false
            )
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
  const drain = () => {
    if (!activeDrain)
      activeDrain = drainOnce().finally(() => {
        activeDrain = undefined;
      });
    return activeDrain;
  };
  client.once(Events.ClientReady, () => {
    if (expectedApplicationId && client.user?.id !== expectedApplicationId) {
      closing = true;
      void client.destroy().catch(() => {});
      return;
    }
    ready = true;
    broker.setGatewayConnected();
    void drain();
  });
  client.on(Events.ShardDisconnect, () => {
    ready = false;
    broker.setGatewayConnected(false);
  });
  client.on(Events.ShardReady, () => {
    if (expectedApplicationId && client.user?.id !== expectedApplicationId)
      return;
    ready = true;
    broker.setGatewayConnected();
    void drain();
  });
  client.on(Events.ShardResume, () => {
    if (expectedApplicationId && client.user?.id !== expectedApplicationId)
      return;
    ready = true;
    broker.setGatewayConnected();
    void drain();
  });
  client.on(Events.MessageCreate, (message) => {
    if (
      capability &&
      (!message.guildId ||
        !capability.legacyMessageAdmission?.(
          message.guildId,
          message.channelId,
        ))
    )
      return;
    if (
      closing ||
      admitted.size >= 64 ||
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
    const task = broker
      .dispatch(a.owner, a.bot, message.guildId, normalized)
      .then(drain)
      .catch(() => {})
      .finally(() => admitted.delete(task));
    admitted.add(task);
  });
  // Never pass Discord errors (which can contain request metadata) to logs.
  client.on(Events.Error, () => {});
  try {
    await client.login(token);
    if (expectedApplicationId && client.user?.id !== expectedApplicationId)
      throw Error("Gateway application identity differs from approval");
  } catch {
    detachCapabilities?.();
    broker.setEnrollmentVerifier?.();
    broker.setGatewayConnected(false);
    await client.destroy().catch(() => {});
    throw Error("Discord gateway login failed");
  }
  const timer = setInterval(() => void drain(), 5000);
  timer.unref();
  return async () => {
    closing = true;
    detachCapabilities?.();
    clearInterval(timer);
    await Promise.allSettled([
      ...admitted,
      ...(activeDrain ? [activeDrain] : []),
    ]);
    await detachCapabilities?.drain();
    ready = false;
    broker.setGatewayConnected(false);
    broker.setEnrollmentVerifier?.();
    await client.destroy();
  };
}
