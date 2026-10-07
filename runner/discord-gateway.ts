import {
  ApplicationCommandOptionType,
  ApplicationCommandType,
  ChannelType,
  ComponentType,
  ButtonStyle,
  Events,
  MessageFlags,
  type Client,
  type ChatInputApplicationCommandData,
  type ApplicationCommandSubCommandData,
} from "discord.js";
import {
  MessageEvent,
  CapabilityEvent,
  ButtonEvent,
  DirectMessageEvent,
  MemberJoinEvent,
  ReactionEvent,
  CommandEvent,
  type Command,
  type ProjectScope,
  RoutingIdentity,
  type ResponsePayload,
} from "../server/discord-capabilities.ts";
import { DiscordRouting } from "./discord-routing.ts";
import {
  DiscordActions,
  type TransportResponse,
  type ResponseTransport,
} from "./discord-actions.ts";
import { discordOccurrenceId } from "../server/discord-event-support.ts";

export function responsePayload(response: TransportResponse) {
  return {
    content: response.text,
    embeds: response.embeds,
    ...(response.components
      ? {
          components: [
            {
              type: ComponentType.ActionRow as const,
              components: response.components.map((b) => ({
                type: ComponentType.Button as const,
                style: ButtonStyle.Primary as const,
                customId: b.customId,
                label: b.label,
              })),
            },
          ],
        }
      : {}),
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
export function topLevelCommandData(
  command: Command,
): ChatInputApplicationCommandData {
  return {
    name: command.name,
    type: ApplicationCommandType.ChatInput,
    description: command.description,
    dmPermission: false,
    defaultMemberPermissions: BigInt(command.memberPermissions),
    options: [...command.options]
      .sort((a, b) => Number(b.required) - Number(a.required))
      .map((o) => ({
        ...o,
        type: optionTypes[o.type],
      })) as ChatInputApplicationCommandData["options"],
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
    const record = routing.commandRecord(bindingId)!;
    const beforeEffect = async () => {
      checkLease(record.sourceHash);
      if (routing.commandRecord(bindingId)?.digest !== digest)
        throw Error("Command plan changed");
      await routing.assertCommandMutation(scope, bindingId, record.sourceHash);
      checkLease(record.sourceHash);
    };
    const desired = plan.topLevel
      ? plan.commands.map((command) => ({
          name: command.name,
          data: topLevelCommandData(command),
          id: plan.previousCommandIds?.[command.name],
        }))
      : plan.commands.length
        ? [
            {
              name: plan.root,
              data: guildCommandData(plan.root, plan.commands),
              id: plan.previousCommandId,
            },
          ]
        : [];
    const ids: Record<string, string> = {};
    let rootId: string | undefined;
    for (const item of desired) {
      await beforeEffect();
      const commands = await client.application.commands.fetch({
        guildId: plan.guildId,
      });
      checkLease(record.sourceHash);
      const existing = commands.find(
        (c) =>
          c.name === item.name && c.type === ApplicationCommandType.ChatInput,
      );
      if (
        (existing && existing.id !== item.id) ||
        (item.id && (!existing || existing.id !== item.id))
      )
        throw Error("Owned command reconciliation required");
      await beforeEffect();
      const result = existing
        ? await client.application.commands.edit(
            existing.id,
            item.data,
            plan.guildId,
          )
        : await client.application.commands.create(item.data, plan.guildId);
      // First persist the SDK receipt even if the lease changed during the await.
      if (plan.topLevel) {
        routing.recordTopLevelCommandId(
          scope,
          bindingId,
          digest,
          item.name,
          result.id,
        );
        ids[item.name] = result.id;
      } else {
        routing.recordRootCommandId(scope, bindingId, digest, result.id);
        rootId = result.id;
      }
      checkLease(record.sourceHash);
    }
    // Delete only after all desired writes succeeded. The durable receipt map
    // is the ownership proof; name equality alone never authorizes a deletion.
    const owned = plan.topLevel
      ? (plan.previousCommandIds ?? {})
      : (plan.ownedRoots ?? {});
    const names = new Set(desired.map((item) => item.name));
    for (const [name, id] of Object.entries(owned)) {
      if (names.has(name)) continue;
      await beforeEffect();
      const commands = await client.application.commands.fetch({
        guildId: plan.guildId,
      });
      checkLease(record.sourceHash);
      const existing = commands.get(id);
      if (
        existing &&
        (existing.name !== name ||
          existing.type !== ApplicationCommandType.ChatInput)
      )
        throw Error("Owned stale command differs");
      if (existing) {
        await beforeEffect();
        await client.application.commands.delete(id, plan.guildId);
      }
      routing.recordCommandDeletion(
        scope,
        bindingId,
        digest,
        name,
        id,
        !!plan.topLevel,
      );
      checkLease(record.sourceHash);
    }
    return plan.topLevel ? { commandIds: ids } : { commandId: rootId };
  });
}
export type CapabilityGateway = {
  legacyMessageAdmission?(guildId: string, channelId: string): boolean;
  routing: DiscordRouting;
  actions: DiscordActions;
  identity: RoutingIdentity;
  execute: (scope: ProjectScope, event: CapabilityEvent) => Promise<unknown>;
};
export type CapabilityGatewayDetach = (() => void) & { drain(): Promise<void> };

// Admission stops synchronously; admitted tasks settle before callers close DBs.
export function attachCapabilityGateway(
  client: Client,
  capability: CapabilityGateway,
  available: () => boolean,
): CapabilityGatewayDetach {
  const { routing, actions } = capability;
  const identity = Object.freeze(RoutingIdentity.parse(capability.identity));
  let stopped = false;
  const tasks = new Set<Promise<unknown>>();
  const live = () =>
    available() &&
    client.user?.id === identity.botUserId &&
    client.application?.id === identity.applicationId;
  const admit = () => !stopped && live() && tasks.size < 64;
  const dispatch = (
    event: CapabilityEvent,
    scope: ProjectScope,
    transport: ResponseTransport,
    receivedAt = routing.now(),
  ) => {
    const task = actions
      .dispatch(
        scope,
        event,
        (ev) => capability.execute(scope, ev),
        transport,
        { receivedAt },
      )
      .catch(() => {})
      .finally(() => tasks.delete(task));
    tasks.add(task);
  };
  const envelope = (
    resolved: {
      binding: ReturnType<DiscordRouting["binding"]>;
      releaseHash: string;
    },
    id: string,
    channelId: string,
    user: { id: string; username: string },
  ) => ({
    version: 2 as const,
    id,
    identityId: identity.identityId,
    applicationId: identity.applicationId,
    credentialGeneration: identity.credentialGeneration,
    bindingId: resolved.binding.bindingId,
    releaseHash: resolved.releaseHash,
    guildId: resolved.binding.guildId,
    channelId,
    authorId: user.id,
    author: user.username.slice(0, 80),
  });
  const scopeOf = (b: ProjectScope): ProjectScope => ({
    ownerId: b.ownerId,
    projectId: b.projectId,
  });
  const channelTransport = (
    scope: ProjectScope,
    event: CapabilityEvent,
  ): ResponseTransport => ({
    reply: async (response, nonce) => {
      if (!live()) throw Error("Gateway unavailable");
      const channel = await client.channels.fetch(event.channelId, {
        force: true,
      });
      if (
        !live() ||
        !channel ||
        (event.kind === "discord.dm"
          ? channel.type !== ChannelType.DM ||
            channel.recipientId !== event.authorId
          : channel.type !== ChannelType.GuildText ||
            channel.guildId !== event.guildId)
      )
        throw Error("Response channel unavailable");
      await routing.checkDelivery(scope, event, !!response.embeds?.length);
      routing.assertEvent(scope, event);
      if (!live()) throw Error("Gateway unavailable");
      if (
        channel.type !== ChannelType.DM &&
        channel.type !== ChannelType.GuildText
      )
        throw Error("Unsupported response channel");
      await channel.send({
        ...responsePayload(response),
        nonce,
        enforceNonce: true,
      });
    },
  });
  const interactionTransport = (
    scope: ProjectScope,
    event: CapabilityEvent,
    interaction:
      | import("discord.js").ChatInputCommandInteraction
      | import("discord.js").ButtonInteraction,
  ): ResponseTransport => {
    const check = () => {
      if (!live()) throw Error("Gateway unavailable");
      routing.assertEvent(scope, event);
    };
    return {
      defer: async (ephemeral) => {
        check();
        await interaction.deferReply({
          flags: ephemeral ? MessageFlags.Ephemeral : undefined,
        });
      },
      reply: async (response) => {
        check();
        await interaction.editReply(responsePayload(response));
      },
      followup: async (response, ephemeral) => {
        check();
        await interaction.followUp({
          ...responsePayload(response),
          flags: ephemeral ? MessageFlags.Ephemeral : undefined,
        });
      },
    };
  };
  const message = (message: import("discord.js").Message) => {
    if (!admit() || message.author.bot) return;
    try {
      if (message.channel.type === ChannelType.DM && !message.guildId) {
        const [resolved] = routing.resolveSubscribed(
          identity.identityId,
          identity.credentialGeneration,
          "directMessages",
        );
        const event = DirectMessageEvent.parse({
          ...envelope(resolved, message.id, message.channelId, message.author),
          kind: "discord.dm",
          text: message.content.slice(0, 4000),
        });
        const scope = scopeOf(resolved.binding);
        dispatch(event, scope, channelTransport(scope, event));
        return;
      }
      if (!message.guildId || message.channel.type !== ChannelType.GuildText)
        return;
      const mentioned = message.mentions.has(client.user!, {
        ignoreEveryone: true,
        ignoreRoles: true,
        ignoreRepliedUser: true,
      });
      const match = message.content.match(
        new RegExp(
          `<@!?${identity.botUserId}>\\s+(/?[a-z][a-z0-9-]{1,31})(?=\\s|$)`,
        ),
      );
      const token = match?.[1];
      const selector =
        token &&
        (token.startsWith("/") ||
          /^p-[a-f0-9]{20}$/.test(token) ||
          routing.knownMessageSelector(
            identity.identityId,
            identity.credentialGeneration,
            message.guildId,
            message.channelId,
            token,
          ))
          ? token.replace(/^\//, "")
          : undefined;
      // /alias is explicit and fails closed; known plain aliases are also accepted.
      const resolved = mentioned
        ? routing.resolveMessage(
            identity.identityId,
            identity.credentialGeneration,
            message.guildId,
            message.channelId,
            selector,
          )
        : routing.resolveSubscribed(
            identity.identityId,
            identity.credentialGeneration,
            "nonMentionMessages",
            message.guildId,
            message.channelId,
          )[0];
      const scope = scopeOf(resolved.binding),
        event = MessageEvent.parse({
          ...envelope(resolved, message.id, message.channelId, message.author),
          kind: "discord.message",
          text: message.content.slice(0, 4000),
          mentioned,
        });
      dispatch(event, scope, channelTransport(scope, event));
    } catch {}
  };
  const interaction = (interaction: import("discord.js").Interaction) => {
    if (
      !admit() ||
      !interaction.inGuild() ||
      !interaction.channelId ||
      interaction.applicationId !== identity.applicationId
    )
      return;
    const receivedAt = Math.min(routing.now(), interaction.createdTimestamp);
    try {
      if (interaction.isButton()) {
        const resolved = routing.resolveButton(
          identity.identityId,
          identity.credentialGeneration,
          interaction.guildId,
          interaction.channelId,
          interaction.user.id,
          interaction.customId,
        );
        const scope = scopeOf(resolved.binding),
          event = ButtonEvent.parse({
            ...envelope(
              resolved,
              interaction.id,
              interaction.channelId,
              interaction.user,
            ),
            kind: "discord.button",
            componentId: interaction.customId,
            button: resolved.button,
          });
        dispatch(
          event,
          scope,
          interactionTransport(scope, event, interaction),
          receivedAt,
        );
        return;
      }
      if (
        !interaction.isChatInputCommand() ||
        interaction.commandGuildId !== interaction.guildId
      )
        return;
      const topLevel = identity.kind === "byob";
      const command = topLevel
        ? interaction.commandName
        : interaction.options.getSubcommand(true);
      const data = interaction.options.data;
      if (
        !topLevel &&
        (data.length !== 1 ||
          data[0].type !== ApplicationCommandOptionType.Subcommand ||
          data[0].name !== command)
      )
        throw Error("Unsupported command topology");
      const args: Record<string, string | number | boolean> =
        Object.create(null);
      for (const o of topLevel ? data : (data[0].options ?? [])) {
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
      });
      const scope = scopeOf(resolved.binding),
        event = CommandEvent.parse({
          ...envelope(
            resolved,
            interaction.id,
            interaction.channelId,
            interaction.user,
          ),
          kind: "discord.command",
          command,
          arguments: resolved.arguments,
        });
      dispatch(
        event,
        scope,
        interactionTransport(scope, event, interaction),
        receivedAt,
      );
    } catch {}
  };
  const memberJoin = (member: import("discord.js").GuildMember) => {
    if (!admit() || member.user.bot || member.joinedTimestamp === null) return;
    try {
      const resolved = routing.resolveSubscribed(
        identity.identityId,
        identity.credentialGeneration,
        "memberJoins",
        member.guild.id,
      );
      for (const route of resolved) {
        if (tasks.size >= 64) break;
        const scope = scopeOf(route.binding);
        const event = MemberJoinEvent.parse({
          ...envelope(
            route,
            discordOccurrenceId("discord.member-join", [
              identity.identityId,
              route.binding.bindingId,
              member.guild.id,
              member.id,
              member.joinedTimestamp,
            ]),
            route.binding.channelIds[0],
            member.user,
          ),
          kind: "discord.member-join",
          joinedAt: member.joinedTimestamp,
        });
        dispatch(event, scope, channelTransport(scope, event));
      }
    } catch {}
  };
  const reaction = (
    reaction:
      | import("discord.js").MessageReaction
      | import("discord.js").PartialMessageReaction,
    user: import("discord.js").User | import("discord.js").PartialUser,
  ) => {
    if (
      !admit() ||
      user.bot ||
      !user.username ||
      reaction.partial ||
      reaction.message.partial ||
      reaction.message.channel.type !== ChannelType.GuildText ||
      !reaction.message.guildId
    )
      return;
    try {
      const emoji = reaction.emoji.id ?? reaction.emoji.name;
      if (!emoji) return;
      const [route] = routing.resolveSubscribed(
        identity.identityId,
        identity.credentialGeneration,
        "reactions",
        reaction.message.guildId,
        reaction.message.channelId,
      );
      const scope = scopeOf(route.binding),
        event = ReactionEvent.parse({
          ...envelope(
            route,
            discordOccurrenceId("discord.reaction", [
              identity.identityId,
              route.binding.bindingId,
              reaction.message.id,
              user.id,
              emoji,
              "add",
            ]),
            reaction.message.channelId,
            { id: user.id, username: user.username },
          ),
          kind: "discord.reaction",
          messageId: reaction.message.id,
          emoji,
          operation: "add",
        });
      dispatch(event, scope, channelTransport(scope, event));
    } catch {}
  };
  client.on(Events.MessageCreate, message);
  client.on(Events.InteractionCreate, interaction);
  client.on(Events.GuildMemberAdd, memberJoin);
  client.on(Events.MessageReactionAdd, reaction);
  const detach = () => {
    stopped = true;
    client.off(Events.MessageCreate, message);
    client.off(Events.InteractionCreate, interaction);
    client.off(Events.GuildMemberAdd, memberJoin);
    client.off(Events.MessageReactionAdd, reaction);
  };
  return Object.assign(detach, {
    drain: async () => {
      detach();
      await Promise.allSettled([...tasks]);
    },
  });
}
