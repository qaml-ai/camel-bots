import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChannelType,
  Events,
  MessageFlags,
  type Client,
  type ChatInputApplicationCommandData,
  type ApplicationCommandSubCommandData,
} from "discord.js";
import {
  MessageEvent,
  CommandEvent,
  type Command,
  type ProjectScope,
  RoutingIdentity,
  type ResponsePayload,
} from "../server/discord-capabilities.ts";
import { DiscordRouting } from "./discord-routing.ts";
import { DiscordActions } from "./discord-actions.ts";

function payload(response: ResponsePayload) {
  return {
    content: response.text,
    embeds: response.embeds,
    allowedMentions: { parse: [] as [] },
  };
}
const optionTypes = {
  string: ApplicationCommandOptionType.String,
  integer: ApplicationCommandOptionType.Integer,
  number: ApplicationCommandOptionType.Number,
  boolean: ApplicationCommandOptionType.Boolean,
  user: ApplicationCommandOptionType.User,
  channel: ApplicationCommandOptionType.Channel,
  role: ApplicationCommandOptionType.Role,
} as const;
export function guildCommandData(
  root: string,
  commands: Command[],
): ChatInputApplicationCommandData {
  return {
    name: root,
    type: ApplicationCommandType.ChatInput,
    description: "Commands for this Camel project",
    dmPermission: false,
    options: commands.map((c) => ({
      name: c.name,
      description: c.description,
      type: ApplicationCommandOptionType.Subcommand,
      options: [...c.options]
        .sort((a, b) => Number(b.required) - Number(a.required))
        .map(
          (o) =>
            ({ ...o, type: optionTypes[o.type] }) as NonNullable<
              ApplicationCommandSubCommandData["options"]
            >[number],
        ),
    })),
  };
}
// Only called by an explicitly authorized installation/publish operation.
// Fetch before each mutation and refuse any command we cannot prove we own.
export async function registerGuildCommands(
  client: Client,
  routing: DiscordRouting,
  scope: ProjectScope,
  bindingId: string,
  digest: string,
  runtimeIdentity: RoutingIdentity,
  available: () => boolean = () => true,
) {
  const lease = Object.freeze(RoutingIdentity.parse(runtimeIdentity));
  const checkLease = (releaseHash?: string) => {
    const b = routing.guard(scope, bindingId, releaseHash);
    if (
      !available() ||
      lease.status !== "ready" ||
      b.identityId !== lease.identityId ||
      b.applicationId !== lease.applicationId ||
      b.credentialGeneration !== lease.credentialGeneration ||
      client.application?.id !== lease.applicationId ||
      client.user?.id !== lease.botUserId
    )
      throw Error("Command transport lease differs");
  };
  checkLease();
  return routing.registerCommands(scope, bindingId, digest, async (plan) => {
    if (client.application?.id !== plan.applicationId)
      throw Error("Command application differs");
    const commands = await client.application.commands.fetch({
      guildId: plan.guildId,
    });
    const existing = commands.find(
      (c) =>
        c.name === plan.root && c.type === ApplicationCommandType.ChatInput,
    );
    if (
      (existing && existing.id !== plan.previousCommandId) ||
      (plan.previousCommandId &&
        (!existing || existing.id !== plan.previousCommandId))
    )
      throw Error("Owned command reconciliation required");
    const record = routing.commandRecord(bindingId)!;
    checkLease(record.sourceHash);
    if (record.digest !== digest) throw Error("Command plan changed");
    const data = guildCommandData(plan.root, plan.commands);
    const result = existing
      ? await client.application.commands.edit(existing.id, data, plan.guildId)
      : await client.application.commands.create(data, plan.guildId);
    return { commandId: result.id };
  });
}
export type CapabilityGateway = {
  // A trusted migration adapter may admit untouched legacy MVP routes only.
  legacyMessageAdmission?(guildId: string, channelId: string): boolean;
  routing: DiscordRouting;
  actions: DiscordActions;
  identity: RoutingIdentity;
  execute: (
    scope: ProjectScope,
    event: MessageEvent | CommandEvent,
  ) => Promise<unknown>;
};
type MessageEvent =
  import("../server/discord-capabilities.ts").CapabilityEvent & {
    kind: "discord.message";
  };
type CommandEvent =
  import("../server/discord-capabilities.ts").CapabilityEvent & {
    kind: "discord.command";
  };

// Attach to an already authenticated platform Client. This adapter never logs,
// reads, persists or passes through interaction.token / client.token.
export function attachCapabilityGateway(
  client: Client,
  capability: CapabilityGateway,
  available: () => boolean,
) {
  const { routing, actions } = capability;
  const identity = Object.freeze(RoutingIdentity.parse(capability.identity));
  let stopped = false;
  const live = () =>
    !stopped &&
    available() &&
    client.user?.id === identity.botUserId &&
    client.application?.id === identity.applicationId;
  const message = (message: import("discord.js").Message) => {
    if (
      !live() ||
      message.author.bot ||
      !message.guildId ||
      message.channel.type !== ChannelType.GuildText ||
      !message.mentions.has(client.user!, {
        ignoreEveryone: true,
        ignoreRoles: true,
        ignoreRepliedUser: true,
      })
    )
      return;
    try {
      // Optional exact selector after the bot mention; arbitrary words do not
      // select tenants. Unselected messages go only to the single default route.
      const mention = new RegExp(
          `<@!?${identity.botUserId}>\\s+(p-[a-f0-9]{20})(?=\\s|$)`,
        ),
        selector = message.content.match(mention)?.[1];
      const resolved = routing.resolveMessage(
          identity.identityId,
          identity.credentialGeneration,
          message.guildId,
          message.channelId,
          selector,
        ),
        b = resolved.binding,
        scope = { ownerId: b.ownerId, projectId: b.projectId };
      const event = MessageEvent.parse({
        version: 2,
        kind: "discord.message",
        id: message.id,
        identityId: identity.identityId,
        applicationId: identity.applicationId,
        credentialGeneration: identity.credentialGeneration,
        bindingId: b.bindingId,
        releaseHash: resolved.releaseHash,
        guildId: message.guildId,
        channelId: message.channelId,
        authorId: message.author.id,
        author: message.author.username.slice(0, 80),
        text: message.content.slice(0, 4000),
        mentioned: true,
      });
      void actions
        .dispatch(
          scope,
          event,
          (ev) => capability.execute(scope, ev),
          {
            reply: async (response, nonce) => {
              if (!live() || message.channel.type !== ChannelType.GuildText)
                throw Error("Gateway unavailable");
              const channel = await client.channels.fetch(event.channelId, {
                force: true,
              });
              if (
                !live() ||
                !channel ||
                channel.type !== ChannelType.GuildText ||
                channel.guildId !== event.guildId
              )
                throw Error("Message channel unavailable");
              await routing.checkDelivery(
                scope,
                event,
                !!response.embeds?.length,
              );
              routing.assertEvent(scope, event);
              if (!live()) throw Error("Gateway unavailable");
              await channel.send({
                ...payload(response),
                nonce,
                enforceNonce: true,
              });
            },
          },
          { receivedAt: routing.now() },
        )
        .catch(() => {});
    } catch {}
  };
  const interaction = (interaction: import("discord.js").Interaction) => {
    if (
      !live() ||
      !interaction.isChatInputCommand() ||
      !interaction.inGuild() ||
      !interaction.channelId ||
      interaction.applicationId !== identity.applicationId ||
      interaction.commandGuildId !== interaction.guildId
    )
      return;
    const receivedAt = Math.min(routing.now(), interaction.createdTimestamp);
    try {
      const command = interaction.options.getSubcommand(true),
        args: Record<string, string | number | boolean> = Object.create(null);
      const data = interaction.options.data;
      if (
        data.length !== 1 ||
        data[0].type !== ApplicationCommandOptionType.Subcommand ||
        data[0].name !== command
      )
        throw Error("Unsupported command topology");
      for (const o of data[0].options ?? []) {
        if (
          Object.hasOwn(args, o.name) ||
          o.options ||
          !["string", "number", "boolean"].includes(typeof o.value)
        )
          throw Error("Unsupported command option");
        args[o.name] = o.value as string | number | boolean;
      }
      const resolved = routing.resolveCommand({
          identityId: identity.identityId,
          credentialGeneration: identity.credentialGeneration,
          applicationId: interaction.applicationId,
          guildId: interaction.guildId,
          channelId: interaction.channelId,
          commandId: interaction.commandId,
          root: interaction.commandName,
          command,
          arguments: args,
          memberPermissions:
            interaction.memberPermissions?.bitfield.toString() ?? "0",
          installationGuildId:
            interaction.authorizingIntegrationOwners?.[0] ?? "",
        }),
        b = resolved.binding,
        scope = { ownerId: b.ownerId, projectId: b.projectId };
      const event = CommandEvent.parse({
        version: 2,
        kind: "discord.command",
        id: interaction.id,
        identityId: identity.identityId,
        applicationId: identity.applicationId,
        credentialGeneration: identity.credentialGeneration,
        bindingId: b.bindingId,
        releaseHash: resolved.releaseHash,
        guildId: interaction.guildId,
        channelId: interaction.channelId,
        authorId: interaction.user.id,
        author: interaction.user.username.slice(0, 80),
        command,
        arguments: resolved.arguments,
      });
      void actions
        .dispatch(
          scope,
          event,
          (ev) => capability.execute(scope, ev),
          {
            defer: async (ephemeral) => {
              if (!live()) throw Error("Gateway unavailable");
              routing.assertEvent(scope, event);
              await interaction.deferReply({
                flags: ephemeral ? MessageFlags.Ephemeral : undefined,
              });
            },
            reply: async (response) => {
              if (!live()) throw Error("Gateway unavailable");
              routing.assertEvent(scope, event);
              await interaction.editReply(payload(response));
            },
            followup: async (response, ephemeral) => {
              if (!live()) throw Error("Gateway unavailable");
              routing.assertEvent(scope, event);
              await interaction.followUp({
                ...payload(response),
                flags: ephemeral ? MessageFlags.Ephemeral : undefined,
              });
            },
          },
          { receivedAt },
        )
        .catch(() => {});
    } catch {}
  };
  client.on(Events.MessageCreate, message);
  client.on(Events.InteractionCreate, interaction);
  return () => {
    stopped = true;
    client.off(Events.MessageCreate, message);
    client.off(Events.InteractionCreate, interaction);
  };
}
