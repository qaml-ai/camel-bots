import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Client,
  ClientUser,
  Message,
  ChatInputCommandInteraction,
  ChannelType,
  Events,
  GatewayIntentBits,
  MessageFlags,
} from "discord.js";
import {
  attachCapabilityGateway,
  registerGuildCommands,
} from "../runner/discord-gateway.ts";
import {
  fixture,
  manifest,
  guild,
  channel,
  user,
  commandId,
} from "./helpers/managed-discord.ts";

async function until(check: () => boolean) {
  const until = Date.now() + 3000;
  while (!check()) {
    assert(Date.now() < until, "fixture did not settle");
    await new Promise((r) => setTimeout(r, 5));
  }
}
test("actual discord.js parsing produces stable message/typed command events and trusted defer/edit/followup without passing tokens or mentions", async () => {
  const f = fixture(),
    client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
    }),
    sent: any[] = [],
    events: any[] = [];
  let detach = () => {};
  try {
    const b = await f.command(),
      root = f.routing.commandRecord(b.bindingId)!.root;
    const bot = {
      id: f.identity().botUserId,
      username: "Platform",
      discriminator: "0",
      bot: true,
    };
    Object.defineProperty(client, "user", {
      value: Reflect.construct(ClientUser, [client, bot]),
    });
    Object.defineProperty(client, "application", {
      value: { id: f.identity().applicationId },
    });
    const ch = {
      id: channel,
      type: ChannelType.GuildText,
      guildId: guild,
      send: async (v: any) => {
        sent.push({ kind: "message", ...v });
      },
    };
    client.channels.cache.set(channel, ch as any);
    Object.defineProperty(client.channels, "fetch", { value: async () => ch });
    detach = attachCapabilityGateway(
      client,
      {
        routing: f.routing,
        actions: f.actions,
        identity: f.identity(),
        execute: async (_scope, event) => {
          events.push(event);
          return {
            actions:
              event.kind === "discord.command"
                ? [
                    {
                      type: "reply",
                      response: { embeds: [{ title: "Visits" }] },
                    },
                    { type: "followup", response: { text: "Done" } },
                  ]
                : [
                    { type: "reply", response: { text: "First" } },
                    { type: "reply", response: { text: "Second" } },
                  ],
          };
        },
      },
      () => true,
    );
    const msg = Reflect.construct(Message, [
      client,
      {
        id: "1556799758314635701",
        channel_id: channel,
        guild_id: guild,
        type: 0,
        content: `<@${bot.id}> hello`,
        author: { id: user, username: "Human", discriminator: "0", bot: false },
        mentions: [bot],
        mention_roles: [],
        mention_everyone: false,
        attachments: [],
        embeds: [],
      },
    ]) as Message;
    Reflect.apply(client.emit, client, [Events.MessageCreate, msg]);
    await until(() => sent.length === 2);
    assert.equal(events[0].authorId, user);
    assert.equal(events[0].version, 2);
    assert.equal(sent[0].nonce, msg.id + "-0");
    assert.equal(sent[1].nonce, msg.id + "-1");
    assert.deepEqual(sent[0].allowedMentions, { parse: [] });
    const id = ((BigInt(f.now() - 1420070400000) << 22n) + 1n).toString();
    const interaction = Reflect.construct(ChatInputCommandInteraction, [
      client,
      {
        id,
        application_id: bot.id,
        type: 2,
        guild_id: guild,
        channel: { id: channel, type: 0 },
        token: "PRIVATE_FIXTURE_INTERACTION",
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
        data: {
          id: commandId,
          name: root,
          type: 1,
          guild_id: guild,
          options: [
            {
              name: "count",
              type: 1,
              options: [{ name: "amount", type: 4, value: 2 }],
            },
          ],
        },
      },
    ]) as ChatInputCommandInteraction;
    Object.defineProperties(interaction, {
      deferReply: {
        value: async (o: any) => {
          sent.push({ kind: "defer", ...o });
        },
      },
      editReply: {
        value: async (o: any) => {
          sent.push({ kind: "edit", ...o });
        },
      },
      followUp: {
        value: async (o: any) => {
          sent.push({ kind: "followup", ...o });
        },
      },
    });
    Reflect.apply(client.emit, client, [Events.InteractionCreate, interaction]);
    await until(() => sent.length === 5);
    assert.equal(sent[2].flags, MessageFlags.Ephemeral);
    assert.equal(sent[3].kind, "edit");
    assert.equal(sent[4].kind, "followup");
    assert.deepEqual(sent[4].allowedMentions, { parse: [] });
    assert.deepEqual(events[1].arguments, { amount: 2 });
    assert.equal(events[1].authorId, user);
    assert(!JSON.stringify(events).includes("PRIVATE_FIXTURE"));
    Reflect.apply(client.emit, client, [Events.InteractionCreate, interaction]);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sent.length, 5);
    detach();
    Reflect.apply(client.emit, client, [Events.MessageCreate, msg]);
    assert.equal(events.length, 2);
  } finally {
    detach();
    await client.destroy();
    f.close();
  }
});
test("command registration refuses an existing foreign root and uses one guild-scoped owned command without bulk mutation", async () => {
  const f = fixture(),
    client = new Client({ intents: [] });
  try {
    const b = await f.bind(),
      plan = f.routing.planCommands(
        f.scope,
        b.bindingId,
        manifest,
        "a".repeat(64),
      );
    let creates = 0;
    const { Collection } = await import("discord.js");
    Object.defineProperty(client, "user", {
      value: { id: f.identity().botUserId },
    });
    Object.defineProperty(client, "application", {
      value: {
        id: f.identity().applicationId,
        commands: {
          fetch: async () =>
            new Collection([
              [
                "foreign",
                { id: "1556799758314635999", name: plan.root, type: 1 },
              ],
            ]),
          create: async () => {
            creates++;
            return { id: commandId };
          },
          set: () => {
            throw Error("Bulk mutation forbidden");
          },
        },
      },
    });
    await assert.rejects(
      registerGuildCommands(
        client,
        f.routing,
        f.scope,
        b.bindingId,
        plan.digest,
        f.identity(),
      ),
      /uncertain/,
    );
    assert.equal(creates, 0);
    const record = f.routing.planCommands(
      f.scope,
      b.bindingId,
      manifest,
      "a".repeat(64),
    );
    (client.application!.commands as any).fetch = async () => new Collection();
    (client.application!.commands as any).create = async (
      data: any,
      g: string,
    ) => {
      creates++;
      assert.equal(g, guild);
      assert.equal(data.name, record.root);
      assert.equal(data.options[0].name, "count");
      return { id: commandId };
    };
    await registerGuildCommands(
      client,
      f.routing,
      f.scope,
      b.bindingId,
      record.digest,
      f.identity(),
    );
    assert.equal(creates, 1);
  } finally {
    await client.destroy();
    f.close();
  }
});
test("stale command transport leases cannot use a new verified binding after credential rotation", async () => {
  const f = fixture(),
    client = new Client({ intents: [] });
  try {
    const stale = f.identity();
    await f.bind();
    f.rotate();
    const binding = await f.bind(),
      plan = f.routing.planCommands(
        f.scope,
        binding.bindingId,
        manifest,
        "a".repeat(64),
      );
    let reads = 0;
    Object.defineProperty(client, "user", { value: { id: stale.botUserId } });
    Object.defineProperty(client, "application", {
      value: {
        id: stale.applicationId,
        commands: {
          fetch: async () => {
            reads++;
            throw Error("Must not read with stale transport");
          },
        },
      },
    });
    await assert.rejects(
      registerGuildCommands(
        client,
        f.routing,
        f.scope,
        binding.bindingId,
        plan.digest,
        stale,
      ),
      /transport lease differs/,
    );
    assert.equal(reads, 0);
    assert.equal(f.routing.commandRecord(binding.bindingId)!.phase, "planned");
  } finally {
    await client.destroy();
    f.close();
  }
});
