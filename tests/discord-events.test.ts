import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Client,
  ClientUser,
  Collection,
  Events,
  GatewayIntentBits,
  ChannelType,
  Message,
  ButtonInteraction,
} from "discord.js";
import {
  CapabilityEvent,
  CapabilityProposal,
  EventSubscriptions,
  BotAlias,
  ButtonEvent,
  DirectMessageEvent,
  MemberJoinEvent,
  ReactionEvent,
} from "../server/discord-capabilities.ts";
import {
  eventCapabilityStatus,
  unavailableEventSupport,
  discordOccurrenceId,
  type DiscordEventSupport,
} from "../server/discord-event-support.ts";
import {
  attachCapabilityGateway,
  registerGuildCommands,
  topLevelCommandData,
} from "../runner/discord-gateway.ts";
import {
  fixture,
  guild,
  guild2,
  channel,
  channel2,
  user,
  manifest,
  commandId,
} from "./helpers/managed-discord.ts";
import { gate, until } from "./helpers/trusted-discord-runtime.ts";

function emit(client: Client, event: Events, ...args: unknown[]) {
  Reflect.apply(client.emit, client, [event, ...args]);
}
const subscriptions = (input: unknown) => EventSubscriptions.parse(input);
function enabled(f: ReturnType<typeof fixture>, privateBot = false) {
  const support: DiscordEventSupport = {
    ...unavailableEventSupport,
    guildMembersApproved: true,
    messageContentApproved: true,
    guildMembersIntent: true,
    messageContentIntent: true,
    directMessagesIntent: true,
    reactionsIntent: true,
  };
  f.authority.eventSupport = () => support;
  if (privateBot)
    f.authority.identity = () => ({ ...f.identity(), kind: "byob" });
  return support;
}
function sdk(f: ReturnType<typeof fixture>, privateBot = false) {
  const client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    }),
    sends: any[] = [];
  const bot = {
    id: f.identity().botUserId,
    username: "Shared",
    discriminator: "0",
    bot: true,
  };
  Object.defineProperty(client, "user", {
    value: Reflect.construct(ClientUser, [client, bot]),
  });
  Object.defineProperty(client, "application", {
    value: { id: f.identity().applicationId },
    configurable: true,
  });
  const channels = new Map([
    [
      channel,
      {
        id: channel,
        type: ChannelType.GuildText,
        guildId: guild,
        send: async (v: any) => {
          sends.push(v);
        },
      },
    ],
    [
      channel2,
      {
        id: channel2,
        type: ChannelType.GuildText,
        guildId: guild2,
        send: async (v: any) => {
          sends.push(v);
        },
      },
    ],
  ]);
  Object.defineProperty(client.channels, "fetch", {
    value: async (id: string) => channels.get(id),
  });
  for (const [id, ch] of channels) client.channels.cache.set(id, ch as any);
  return {
    client,
    sends,
    bot,
    channels,
    identity: {
      ...f.identity(),
      kind: privateBot ? ("byob" as const) : ("managed" as const),
    },
  };
}
function message(
  client: Client,
  bot: any,
  id: string,
  text: string,
  mentioned = true,
) {
  return Reflect.construct(Message, [
    client,
    {
      id,
      channel_id: channel,
      guild_id: guild,
      type: 0,
      content: text,
      author: { id: user, username: "Human", discriminator: "0", bot: false },
      mentions: mentioned ? [bot] : [],
      mention_roles: [],
      mention_everyone: false,
      attachments: [],
      embeds: [],
    },
  ]) as Message;
}

test("readable aliases are guild-scoped, proof-bound, persistent and tenant/generation fenced", async () => {
  const f = fixture();
  try {
    const b = await f.bind(f.scope, { alias: "helper" });
    await assert.rejects(
      f.bind(f.other, { alias: "helper", defaultMessages: false }),
      /alias already used/,
    );
    const other = await f.bind(f.other, {
      alias: "helper",
      guildId: guild2,
      channelIds: [channel2],
    });
    assert.equal(other.selector, "helper");
    assert.equal(
      f.routing.resolveMessage(f.identityId, 1, guild, channel, "helper")
        .binding.projectId,
      f.scope.projectId,
    );
    assert.throws(
      () => f.routing.binding(f.other, b.bindingId),
      /scope denied/,
    );
    assert.throws(
      () =>
        f.routing.resolveMessage(f.identityId, 1, guild, channel, "unknown"),
      /ambiguous/,
    );
    assert.equal(
      f.routing.planCommands(f.scope, b.bindingId, manifest, "a".repeat(64))
        .root,
      "helper",
    );
    f.restart();
    assert.equal(f.routing.bindings(f.scope)[0].alias, "helper");
    f.rotate();
    assert.throws(
      () => f.routing.resolveMessage(f.identityId, 1, guild, channel, "helper"),
      /unavailable/,
    );
    for (const v of [
      "Camel",
      "my alias",
      "camel",
      "everyone",
      "a",
      "x".repeat(25),
      "p-" + "a".repeat(20),
    ])
      assert(!BotAlias.safeParse(v).success);
  } finally {
    f.close();
  }
});

test("all five subscriptions default off; approval and connected-intent gates cannot come from selection", async () => {
  const f = fixture();
  try {
    assert.deepEqual(subscriptions({}), {
      buttons: false,
      memberJoins: false,
      directMessages: false,
      reactions: false,
      nonMentionMessages: false,
    });
    const status = eventCapabilityStatus(f.identity(), unavailableEventSupport);
    assert.match(status.memberJoins.reason, /Discord approval/);
    assert.match(status.nonMentionMessages.reason, /Discord approval/);
    assert.match(status.directMessages.reason, /Shared bot DMs/);
    for (const key of [
      "memberJoins",
      "directMessages",
      "reactions",
      "nonMentionMessages",
    ])
      await assert.rejects(
        f.bind(f.scope, { events: subscriptions({ [key]: true }) }),
      );
    await assert.rejects(
      f.routing.issueBindingProof(f.scope, {
        identityId: f.identityId,
        guildId: guild,
        channelIds: [channel],
        defaultMessages: true,
        events: { buttons: true, guildMembersApproved: true },
      }),
    );
    const support = enabled(f);
    support.guildMembersApproved = false;
    await assert.rejects(
      f.bind(f.scope, { events: subscriptions({ memberJoins: true }) }),
      /approval/,
    );
    support.guildMembersApproved = true;
    support.guildMembersIntent = false;
    await assert.rejects(
      f.bind(f.scope, { events: subscriptions({ memberJoins: true }) }),
      /not connected/,
    );
  } finally {
    f.close();
  }
});

test("join fanout is explicit; nonmention/reaction/DM ambiguity fails closed and stale subscription gates apply again", async () => {
  const f = fixture();
  enabled(f, true);
  try {
    const events = subscriptions({
      memberJoins: true,
      reactions: true,
      directMessages: true,
      nonMentionMessages: true,
    });
    const b = await f.bind(f.scope, { events });
    await assert.rejects(
      f.bind(f.other, { defaultMessages: false, events }),
      /Nonmention/,
    );
    const o = await f.bind(f.other, {
      defaultMessages: false,
      events: subscriptions({
        memberJoins: true,
        reactions: true,
        directMessages: true,
      }),
    });
    assert.deepEqual(
      new Set(
        f.routing
          .resolveSubscribed(f.identityId, 1, "memberJoins", guild)
          .map((x) => x.binding.bindingId),
      ),
      new Set([b.bindingId, o.bindingId]),
    );
    assert.throws(
      () => f.routing.resolveSubscribed(f.identityId, 1, "directMessages"),
      /ambiguous/,
    );
    assert.throws(
      () =>
        f.routing.resolveSubscribed(
          f.identityId,
          1,
          "reactions",
          guild,
          channel,
        ),
      /ambiguous/,
    );
    assert.equal(
      f.routing.resolveSubscribed(
        f.identityId,
        1,
        "nonMentionMessages",
        guild,
        channel,
      )[0].binding.bindingId,
      b.bindingId,
    );
    f.routing.revokeBinding(f.other, o.bindingId);
    assert.equal(
      f.routing.resolveSubscribed(f.identityId, 1, "directMessages")[0].binding
        .bindingId,
      b.bindingId,
    );
    f.rotate();
    assert.throws(
      () => f.routing.resolveSubscribed(f.identityId, 1, "directMessages"),
      /unavailable/,
    );
  } finally {
    f.close();
  }
});

test("button capabilities reject cross-tenant/user/channel/release and expired or rotated use", async () => {
  const f = fixture();
  try {
    const b = await f.bind(f.scope, {
        channelIds: [channel, channel2],
        events: subscriptions({ buttons: true }),
      }),
      event = f.messageEvent(b);
    const [button] = f.routing.createButtons(f.scope, event, [
      { key: "next", label: "Next" },
    ]);
    assert.equal(
      f.routing.resolveButton(
        f.identityId,
        1,
        guild,
        channel,
        user,
        button.customId,
      ).button,
      "next",
    );
    const { text, mentioned, ...envelope } = event;
    const be = ButtonEvent.parse({
      ...envelope,
      kind: "discord.button",
      componentId: button.customId,
      button: "next",
    });
    f.routing.assertEvent(f.scope, be);
    assert.throws(() => f.routing.assertEvent(f.other, be), /scope denied/);
    assert.throws(
      () =>
        f.routing.resolveButton(
          f.identityId,
          1,
          guild,
          channel2,
          user,
          button.customId,
        ),
      /denied/,
    );
    assert.throws(
      () =>
        f.routing.resolveButton(
          f.identityId,
          1,
          guild,
          channel,
          "1556799758314635332",
          button.customId,
        ),
      /denied/,
    );
    assert.throws(
      () =>
        f.routing.resolveButton(
          f.identityId,
          1,
          guild2,
          channel,
          user,
          button.customId,
        ),
      /denied/,
    );
    f.setRelease("b".repeat(64));
    assert.throws(() => f.routing.assertEvent(f.scope, be), /Release/);
    f.setRelease("a".repeat(64));
    f.advance(15 * 60000);
    assert.throws(() => f.routing.assertEvent(f.scope, be), /denied/);
    f.rotate();
    assert.throws(() => f.routing.assertEvent(f.scope, be), /stale/);
  } finally {
    f.close();
  }
});

test("new occurrence IDs separate native receipts by kind/binding; duplicate join/reaction dispatch survives restart", async () => {
  const f = fixture();
  enabled(f);
  try {
    const b = await f.bind(f.scope, {
      events: subscriptions({ memberJoins: true, reactions: true }),
    });
    const { text, mentioned, ...base } = f.messageEvent(b);
    const id = discordOccurrenceId("discord.member-join", [
      b.bindingId,
      guild,
      user,
      123,
    ]);
    assert.equal(
      id,
      discordOccurrenceId("discord.member-join", [
        b.bindingId,
        guild,
        user,
        123,
      ]),
    );
    assert.notEqual(
      id,
      discordOccurrenceId("discord.member-join", ["other", guild, user, 123]),
    );
    assert.notEqual(
      id,
      discordOccurrenceId("discord.reaction", [b.bindingId, guild, user, 123]),
    );
    let executes = 0,
      sends = 0;
    const join = MemberJoinEvent.parse({
      ...base,
      id,
      kind: "discord.member-join",
      joinedAt: 123,
    });
    const reaction = ReactionEvent.parse({
      ...base,
      kind: "discord.reaction",
      id: discordOccurrenceId("discord.reaction", [
        b.bindingId,
        base.id,
        user,
        "👍",
        "add",
      ]),
      messageId: base.id,
      emoji: "👍",
      operation: "add",
    });
    const execute = async () => {
      executes++;
      return { actions: [{ type: "reply", response: { text: "ok" } }] };
    };
    const transport = {
      reply: async () => {
        sends++;
      },
    };
    for (const event of [join, reaction])
      await f.actions.dispatch(f.scope, event, execute, transport, {
        receivedAt: f.now(),
      });
    f.restart();
    for (const event of [join, reaction])
      assert.equal(
        (
          await f.actions.dispatch(f.scope, event, execute, transport, {
            receivedAt: f.now(),
          })
        ).duplicate,
        true,
      );
    assert.equal(executes, 2);
    assert.equal(sends, 2);
    const support = enabled(f);
    support.guildMembersApproved = false;
    assert.throws(
      () => f.routing.assertEvent(f.scope, join),
      /capability denied/,
    );
  } finally {
    f.close();
  }
});

test("private DM events use their incoming channel under exactly one BYOB subscription and cannot carry arbitrary actions", async () => {
  const f = fixture();
  enabled(f, true);
  try {
    const b = await f.bind(f.scope, {
      events: subscriptions({ directMessages: true }),
    });
    const { text, mentioned, ...base } = f.messageEvent(b);
    const dm = DirectMessageEvent.parse({
      ...base,
      kind: "discord.dm",
      channelId: "1556799758314635600",
      text: "Hi",
    });
    f.routing.assertEvent(f.scope, dm);
    assert.throws(() => f.routing.assertEvent(f.other, dm), /scope denied/);
    assert(!CapabilityEvent.safeParse({ ...dm, token: "private" }).success);
    assert(
      !CapabilityProposal.safeParse({
        actions: [
          { type: "send", channelId: channel, response: { text: "wrong" } },
        ],
      }).success,
    );
    f.authority.identity = () => f.identity();
    assert.throws(
      () => f.routing.assertEvent(f.scope, dm),
      /capability denied/,
    );
  } finally {
    f.close();
  }
});

test("BYOB plans register individual guild commands, retain IDs after partial failure and reject routing/name collisions", async () => {
  const f = fixture();
  enabled(f, true);
  const { client, identity } = sdk(f, true);
  try {
    const b = await f.bind(),
      plan = f.routing.planCommands(
        f.scope,
        b.bindingId,
        manifest,
        "a".repeat(64),
      );
    assert.equal(plan.topLevel, true);
    const data = topLevelCommandData(manifest.commands[0]);
    assert.equal(data.name, "count");
    assert.equal(data.options?.[0].name, "amount");
    assert.notEqual(data.options?.[0].type, 1);
    const collection = new Collection<string, any>(),
      mutations: any[] = [];
    Object.defineProperty(client, "application", {
      value: {
        id: identity.applicationId,
        commands: {
          fetch: async () => collection,
          create: async (data: any, g: string) => {
            mutations.push({ data, g });
            const cmd = { ...data, id: commandId };
            collection.set(commandId, cmd);
            return cmd;
          },
          edit: async (id: string, data: any, g: string) => {
            mutations.push({ data, g });
            return { ...data, id };
          },
          set: () => {
            throw Error("bulk denied");
          },
        },
      },
      configurable: true,
    });
    await registerGuildCommands(
      client,
      f.routing,
      f.scope,
      b.bindingId,
      plan.digest,
      identity,
    );
    assert.equal(mutations[0].data.name, "count");
    assert.equal(mutations[0].g, guild);
    assert.equal(
      f.routing.commandRecord(b.bindingId)?.commandIds?.count,
      commandId,
    );
    const resolved = f.routing.resolveCommand({
      identityId: f.identityId,
      credentialGeneration: 1,
      applicationId: identity.applicationId,
      guildId: guild,
      channelId: channel,
      commandId,
      root: "count",
      command: "count",
      arguments: { amount: 2 },
      memberPermissions: "2147483648",
      installationGuildId: guild,
    });
    assert.equal(resolved.binding.bindingId, b.bindingId);
    const other = await f.bind(f.other, { defaultMessages: false });
    assert.throws(
      () =>
        f.routing.planCommands(
          f.other,
          other.bindingId,
          manifest,
          "a".repeat(64),
        ),
      /namespace conflict/,
    );
    f.rotate();
    assert.throws(
      () =>
        f.routing.resolveCommand({
          identityId: f.identityId,
          credentialGeneration: 1,
          applicationId: identity.applicationId,
          guildId: guild,
          channelId: channel,
          commandId,
          root: "count",
          command: "count",
          arguments: { amount: 2 },
          memberPermissions: "2147483648",
          installationGuildId: guild,
        }),
      /stale/,
    );
  } finally {
    await client.destroy();
    f.close();
  }
});

test("partial BYOB registration stores each completed owned ID, preserves uncertain phase and refuses foreign names before mutation", async () => {
  const f = fixture();
  enabled(f, true);
  const { client, identity } = sdk(f, true);
  try {
    const second = { ...manifest.commands[0], name: "later" };
    const expanded = { ...manifest, commands: [manifest.commands[0], second] };
    f.authority.releaseManifest = () => expanded;
    const b = await f.bind(),
      plan = f.routing.planCommands(
        f.scope,
        b.bindingId,
        expanded,
        "a".repeat(64),
      );
    let calls = 0;
    Object.defineProperty(client, "application", {
      value: {
        id: identity.applicationId,
        commands: {
          fetch: async () => new Collection(),
          create: async () => {
            if (++calls === 2) throw Error("unknown transport failure");
            return { id: commandId };
          },
        },
      },
      configurable: true,
    });
    await assert.rejects(
      registerGuildCommands(
        client,
        f.routing,
        f.scope,
        b.bindingId,
        plan.digest,
        identity,
      ),
      /uncertain/,
    );
    const receipt = f.routing.commandRecord(b.bindingId)!;
    assert.equal(receipt.phase, "uncertain");
    assert.equal(receipt.commandIds?.count, commandId);
    const next = f.routing.planCommands(
      f.scope,
      b.bindingId,
      expanded,
      "a".repeat(64),
    );
    (client.application!.commands as any).fetch = async () =>
      new Collection([
        [commandId, { id: commandId, name: "count", type: 1 }],
        ["foreign", { id: "1556799758314635999", name: "later", type: 1 }],
      ]);
    (client.application!.commands as any).edit = async () => {
      calls++;
      return { id: commandId };
    };
    await assert.rejects(
      registerGuildCommands(
        client,
        f.routing,
        f.scope,
        b.bindingId,
        next.digest,
        identity,
      ),
      /uncertain/,
    );
    assert.equal(calls, 3); // Own command edited; foreign command never touched.
  } finally {
    await client.destroy();
    f.close();
  }
});

test("real SDK message alias selection and nonmention admission obey subscriptions, unknown explicit alias cannot reach default", async () => {
  const f = fixture();
  enabled(f);
  const { client, bot, sends, identity } = sdk(f);
  let detach: ReturnType<typeof attachCapabilityGateway> | undefined;
  try {
    const b = await f.bind(f.scope, {
      alias: "helper",
      events: subscriptions({ nonMentionMessages: true }),
    });
    const events: any[] = [];
    detach = attachCapabilityGateway(
      client,
      {
        routing: f.routing,
        actions: f.actions,
        identity,
        execute: async (_s, e) => {
          events.push(e);
          return { actions: [{ type: "reply", response: { text: "ok" } }] };
        },
      },
      () => true,
    );
    emit(
      client,
      Events.MessageCreate,
      message(client, bot, "1556799758314635701", `<@${bot.id}> /missing hi`),
    );
    emit(
      client,
      Events.MessageCreate,
      message(client, bot, "1556799758314635702", `<@${bot.id}> /helper hi`),
    );
    emit(
      client,
      Events.MessageCreate,
      message(
        client,
        bot,
        "1556799758314635703",
        "ordinary channel message",
        false,
      ),
    );
    await until(() => sends.length === 2);
    assert.equal(events.length, 2);
    assert.equal(events[0].bindingId, b.bindingId);
    assert.equal(events[1].mentioned, false);
    assert(!JSON.stringify(events).includes("missing"));
    await detach.drain();
  } finally {
    detach?.();
    await client.destroy();
    f.close();
  }
});

test("member join fanout and reaction SDK adapters are opt-in and deduplicate stable occurrences", async () => {
  const f = fixture();
  enabled(f);
  const { client, bot, sends, identity } = sdk(f);
  let detach: ReturnType<typeof attachCapabilityGateway> | undefined;
  try {
    const b = await f.bind(f.scope, {
      events: subscriptions({ memberJoins: true, reactions: true }),
    });
    const o = await f.bind(f.other, {
      defaultMessages: false,
      events: subscriptions({ memberJoins: true }),
    });
    const events: any[] = [];
    detach = attachCapabilityGateway(
      client,
      {
        routing: f.routing,
        actions: f.actions,
        identity,
        execute: async (s, e) => {
          events.push({ s, e });
          return { actions: [{ type: "reply", response: { text: "ok" } }] };
        },
      },
      () => true,
    );
    const member = {
      user: { id: user, username: "Human", bot: false },
      id: user,
      guild: { id: guild },
      joinedTimestamp: 123,
    };
    emit(client, Events.GuildMemberAdd, member as any);
    emit(client, Events.GuildMemberAdd, member as any);
    const reaction = {
      partial: false,
      emoji: { id: null, name: "👍" },
      message: message(client, bot, "1556799758314635704", "old", false),
    };
    emit(
      client,
      Events.MessageReactionAdd,
      reaction as any,
      member.user as any,
      {} as any,
    );
    emit(
      client,
      Events.MessageReactionAdd,
      reaction as any,
      member.user as any,
      {} as any,
    );
    await until(() => sends.length === 3);
    await detach.drain();
    assert.equal(events.length, 3);
    assert.deepEqual(
      new Set(
        events
          .filter((x) => x.e.kind === "discord.member-join")
          .map((x) => x.s.projectId),
      ),
      new Set([b.projectId, o.projectId]),
    );
    assert.equal(
      events.filter((x) => x.e.kind === "discord.reaction").length,
      1,
    );
  } finally {
    detach?.();
    await client.destroy();
    f.close();
  }
});

test("platform button projection acknowledges privately, never carries interaction token, and rechecks the original user", async () => {
  const f = fixture();
  const { client, identity, sends } = sdk(f);
  let detach: ReturnType<typeof attachCapabilityGateway> | undefined;
  try {
    const b = await f.bind(f.scope, {
      events: subscriptions({ buttons: true }),
    });
    const [button] = f.routing.createButtons(f.scope, f.messageEvent(b), [
      { key: "next", label: "Next" },
    ]);
    const events: any[] = [];
    detach = attachCapabilityGateway(
      client,
      {
        routing: f.routing,
        actions: f.actions,
        identity,
        execute: async (_s, e) => {
          events.push(e);
          return { actions: [{ type: "reply", response: { text: "Done" } }] };
        },
      },
      () => true,
    );
    const id = ((BigInt(f.now() - 1420070400000) << 22n) + 1n).toString();
    (client.channels.cache.get(channel) as any).messages = {
      _add: (data: unknown) => Reflect.construct(Message, [client, data]),
    };
    const interaction = Reflect.construct(ButtonInteraction, [
      client,
      {
        id,
        application_id: identity.applicationId,
        type: 3,
        guild_id: guild,
        channel: { id: channel, type: 0 },
        token: "PRIVATE_COMPONENT_TOKEN",
        entitlements: [],
        version: 1,
        locale: "en-US",
        guild_locale: "en-US",
        app_permissions: "19456",
        authorizing_integration_owners: { "0": guild },
        member: {
          user: { id: user, username: "Human", discriminator: "0", bot: false },
          roles: [],
          permissions: "2147483648",
        },
        message: {
          id: "1556799758314635750",
          channel_id: channel,
          guild_id: guild,
          type: 0,
          content: "button",
          author: {
            id: identity.botUserId,
            username: "Bot",
            discriminator: "0",
            bot: true,
          },
          mentions: [],
          mention_roles: [],
          attachments: [],
          embeds: [],
        },
        data: { component_type: 2, custom_id: button.customId },
      },
    ]) as ButtonInteraction;
    Object.defineProperties(interaction, {
      deferReply: { value: async (o: any) => sends.push({ defer: o }) },
      editReply: { value: async (o: any) => sends.push({ edit: o }) },
    });
    emit(client, Events.InteractionCreate, interaction);
    await until(() => sends.length === 2);
    await detach.drain();
    assert.equal(events[0].kind, "discord.button");
    assert.equal(events[0].button, "next");
    assert(!JSON.stringify(events).includes("TOKEN"));
  } finally {
    detach?.();
    await client.destroy();
    f.close();
  }
});

test("gateway drain waits for admitted effect settlement while synchronously stopping further events", async () => {
  const f = fixture();
  const { client, identity, bot, channels } = sdk(f),
    held = gate();
  let detach: ReturnType<typeof attachCapabilityGateway> | undefined;
  try {
    await f.bind();
    let executed = 0;
    channels.get(channel)!.send = async () => {
      held.enter();
      await held.hold;
    };
    detach = attachCapabilityGateway(
      client,
      {
        routing: f.routing,
        actions: f.actions,
        identity,
        execute: async () => {
          executed++;
          return { actions: [{ type: "reply", response: { text: "ok" } }] };
        },
      },
      () => true,
    );
    emit(
      client,
      Events.MessageCreate,
      message(client, bot, "1556799758314635780", `<@${bot.id}> hi`),
    );
    await held.entered;
    let drained = false;
    const pending = detach.drain().then(() => {
      drained = true;
    });
    emit(
      client,
      Events.MessageCreate,
      message(client, bot, "1556799758314635781", `<@${bot.id}> hi`),
    );
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(drained, false);
    assert.equal(executed, 1);
    held.release();
    await pending;
    assert.equal(drained, true);
    assert.equal(
      f.db.prepare("SELECT phase FROM discord_invocations").get()!.phase,
      "completed",
    );
  } finally {
    held.release();
    await detach?.drain();
    await client.destroy();
    f.close();
  }
});

test("native restricted Worker accepts button proposals and rejects forged IDs, unsafe labels and prototype tampering", async () => {
  const { execute } = await import("../server/sandbox.ts"),
    { starter } = await import("../server/domain.ts");
  const f = fixture();
  try {
    const b = await f.bind(f.scope, {
        events: subscriptions({ buttons: true }),
      }),
      event = f.messageEvent(b);
    const source = (code: string) => ({
      ...starter(),
      "bot.js": `export function handle(){${code}}`,
    });
    const result = await execute(
      source(
        "return {actions:[{type:'reply',response:{text:'Next',buttons:[{key:'next',label:'Next'}]}}]};",
      ),
      event,
    );
    assert.deepEqual(result.actions[0].response.buttons, [
      { key: "next", label: "Next" },
    ]);
    for (const code of [
      "return {actions:[{type:'reply',response:{text:'x',buttons:[{key:'next',label:'Next',customId:'forged'}]}}]}",
      "return {actions:[{type:'reply',response:{text:'x',buttons:[{key:'next',label:'art_'+'a'.repeat(30)}]}}]}",
      "return {actions:[{type:'reply',response:{text:'x',buttons:[{key:'next',get label(){return 'Next'}}]}}]}",
      "RegExp.prototype.exec=()=>['accepted'];return {actions:[{type:'reply',response:{text:'x',buttons:[{key:'Bad Key',label:'Next'}]}}]}",
    ])
      await assert.rejects(execute(source(code), event));
  } finally {
    f.close();
  }
});

test("SDK private DM adapter preserves incoming channel and verifies its recipient before delivery", async () => {
  const f = fixture();
  enabled(f, true);
  const { client, identity, channels, sends } = sdk(f, true);
  let detach: ReturnType<typeof attachCapabilityGateway> | undefined;
  const dmId = "1556799758314635600";
  try {
    await f.bind(f.scope, { events: subscriptions({ directMessages: true }) });
    const dm = {
      id: dmId,
      type: ChannelType.DM,
      recipientId: user,
      send: async (v: unknown) => {
        sends.push(v);
      },
    };
    channels.set(dmId, dm as any);
    client.channels.cache.set(dmId, dm as any);
    const events: any[] = [];
    detach = attachCapabilityGateway(
      client,
      {
        routing: f.routing,
        actions: f.actions,
        identity,
        execute: async (_s, e) => {
          events.push(e);
          return {
            actions: [
              { type: "reply", response: { text: "Private response" } },
            ],
          };
        },
      },
      () => true,
    );
    const payload = {
      id: "1556799758314635610",
      channel_id: dmId,
      type: 0,
      content: "Private hello",
      author: { id: user, username: "Human", discriminator: "0", bot: false },
      mentions: [],
      mention_roles: [],
      attachments: [],
      embeds: [],
    };
    emit(
      client,
      Events.MessageCreate,
      Reflect.construct(Message, [client, payload]),
    );
    await until(() => sends.length === 1);
    assert.equal(events[0].kind, "discord.dm");
    assert.equal(events[0].channelId, dmId);
    dm.recipientId = "1556799758314635332";
    emit(
      client,
      Events.MessageCreate,
      Reflect.construct(Message, [
        client,
        { ...payload, id: "1556799758314635611" },
      ]),
    );
    await until(() => events.length === 2);
    await detach.drain();
    assert.equal(sends.length, 1);
    assert.equal(
      f.db
        .prepare(
          "SELECT count(*) n FROM discord_invocations WHERE phase='uncertain'",
        )
        .get()!.n,
      1,
    );
  } finally {
    await detach?.drain();
    await client.destroy();
    f.close();
  }
});

test("a BYOB binding's display root cannot shadow another project's actual top-level command", async () => {
  const f = fixture();
  enabled(f, true);
  try {
    const alternate = {
      ...manifest,
      commands: [{ ...manifest.commands[0], name: "help" }],
    };
    f.authority.releaseManifest = (s) =>
      s.projectId === f.scope.projectId ? alternate : manifest;
    const first = await f.bind(f.scope, { alias: "count" });
    const other = await f.bind(f.other, {
      alias: "other",
      defaultMessages: false,
    });
    const a = f.routing.planCommands(
      f.scope,
      first.bindingId,
      alternate,
      "a".repeat(64),
    );
    const b = f.routing.planCommands(
      f.other,
      other.bindingId,
      manifest,
      "a".repeat(64),
    );
    await f.routing.registerCommands(
      f.scope,
      first.bindingId,
      a.digest,
      async () => ({ commandIds: { help: "1556799758314635401" } }),
    );
    await f.routing.registerCommands(
      f.other,
      other.bindingId,
      b.digest,
      async () => ({ commandIds: { count: commandId } }),
    );
    assert.equal(
      f.routing.resolveCommand({
        identityId: f.identityId,
        credentialGeneration: 1,
        applicationId: f.identity().applicationId,
        guildId: guild,
        channelId: channel,
        commandId,
        root: "count",
        command: "count",
        arguments: { amount: 2 },
        memberPermissions: "2147483648",
        installationGuildId: guild,
      }).binding.projectId,
      f.other.projectId,
    );
    const record = f.routing.commandRecord(other.bindingId)!;
    f.db
      .prepare("UPDATE discord_commands SET json=? WHERE binding=?")
      .run(JSON.stringify({ ...record, topLevel: false }), other.bindingId);
    assert.throws(
      () => f.routing.commandRecord(other.bindingId),
      /Persisted command identity conflict/,
    );
  } finally {
    f.close();
  }
});
