import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  Client,
  ClientUser,
  Collection,
  ChannelType,
  Events,
  Message,
  ChatInputCommandInteraction,
} from "discord.js";
import { Broker } from "../../runner/broker.ts";
import type { Executor } from "../../runner/gvisor.ts";
import {
  DiscordPlatformRuntime,
  type DiscordPlatformRuntimeOptions,
} from "../../runner/discord-platform-runtime.ts";
import { EncryptedSqliteSecretBackend } from "../../server/byob-vault.ts";
import { listenControl } from "../../runner/control.ts";
import { RestrictedDiscordPlatformClient } from "../../server/discord-platform-rpc.ts";
import type {
  RuntimeLease,
  DiscordIdentityRuntimeOptions,
} from "../../runner/discord-identity-runtime.ts";
import {
  guild,
  channel,
  guild2,
  channel2,
  user,
  commandId,
} from "./managed-discord.ts";

export function gate() {
  let release!: () => void, enter!: () => void;
  return {
    hold: new Promise<void>((resolve) => {
      release = resolve;
    }),
    entered: new Promise<void>((resolve) => {
      enter = resolve;
    }),
    release: () => release(),
    enter: () => enter(),
  };
}
export async function until(check: () => boolean, timeout = 10000) {
  const deadline = Date.now() + timeout;
  while (!check()) {
    if (Date.now() >= deadline)
      throw Error("Synthetic root runtime did not settle");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
export function trustedDiscordClients() {
  const clients: {
    client: Client;
    lease: RuntimeLease;
    destroyed: number;
    sdkReady: boolean;
    sends: unknown[];
    edits: unknown[];
    defers: unknown[];
    permissionReads: number;
    commandMutations: number;
  }[] = [];
  let permissions = 19456n;
  let permissionGate: ReturnType<typeof gate> | undefined;
  let commandGate: ReturnType<typeof gate> | undefined;
  const factory: NonNullable<DiscordIdentityRuntimeOptions["createClient"]> = (
    options,
    lease,
  ) => {
    const client = new Client(options);
    const record = {
      client,
      lease,
      destroyed: 0,
      sdkReady: false,
      sends: [] as unknown[],
      edits: [] as unknown[],
      defers: [] as unknown[],
      permissionReads: 0,
      commandMutations: 0,
    };
    clients.push(record);
    const bot = {
      id: lease.botUserId,
      username: "Synthetic",
      discriminator: "0",
      bot: true,
    };
    const commands = new Collection<
      string,
      { id: string; name: string; type: number }
    >();
    const channels = new Map(
      [
        [channel, guild],
        [channel2, guild2],
      ].map(([id, guildId]) => [
        id,
        {
          id,
          guildId,
          type: ChannelType.GuildText,
          guild: {
            id: guildId,
            members: {
              resolve: () => null,
              fetchMe: async () => {
                record.permissionReads++;
                const wait = permissionGate;
                if (wait) {
                  wait.enter();
                  await wait.hold;
                }
                return { id: lease.botUserId };
              },
            },
          },
          permissionsFor: () => ({ bitfield: permissions }),
          send: async (payload: unknown) => {
            record.sends.push(payload);
          },
        },
      ]),
    );
    Object.defineProperties(client, {
      user: { value: Reflect.construct(ClientUser, [client, bot]) },
      isReady: { value: () => record.sdkReady },
      application: {
        value: {
          id: lease.applicationId,
          commands: {
            fetch: async () => {
              const wait = commandGate;
              if (wait) {
                wait.enter();
                await wait.hold;
              }
              return commands;
            },
            create: async (
              data: { name: string; type: number },
              guildId: string,
            ) => {
              if (![guild, guild2].includes(guildId))
                throw Error("Synthetic guild differs");
              record.commandMutations++;
              const command = {
                id: commandId,
                name: data.name,
                type: data.type,
              };
              commands.set(commandId, command);
              return command;
            },
            edit: async () => {
              record.commandMutations++;
              return { id: commandId };
            },
          },
        },
      },
      login: {
        value: async (token: string) => {
          if (!token.startsWith("synthetic-"))
            throw Error("Only synthetic fixture credentials admitted");
          record.sdkReady = true;
          client.emit(Events.ClientReady, client as never);
          return "synthetic-login";
        },
      },
      destroy: {
        value: async () => {
          record.destroyed++;
          record.sdkReady = false;
        },
      },
    });
    Object.defineProperty(client.guilds, "fetch", {
      value: async (id: string) => {
        const values = [...channels.values()].filter(
          (channel) => channel.guildId === id,
        );
        if (!values.length) throw Error("Unknown synthetic server");
        return {
          ...values[0].guild,
          channels: {
            fetch: async () =>
              new Map(
                values.map((value, index) => [
                  value.id,
                  { ...value, name: index ? "testing" : "general" },
                ]),
              ),
          },
        };
      },
    });
    for (const [id, value] of channels)
      client.channels.cache.set(id, value as never);
    Object.defineProperty(client.channels, "fetch", {
      value: async (id: string) => channels.get(id),
    });
    return client;
  };
  return {
    clients,
    factory,
    setPermissions: (value: bigint) => {
      permissions = value;
    },
    setPermissionGate: (value: typeof permissionGate) => {
      permissionGate = value;
    },
    setCommandGate: (value: typeof commandGate) => {
      commandGate = value;
    },
    message(
      index: number,
      id: string,
      authorId = user,
      guildId = guild,
      channelId = channel,
    ) {
      const { client, lease } = clients[index];
      const msg = Reflect.construct(Message, [
        client,
        {
          id,
          channel_id: channelId,
          guild_id: guildId,
          type: 0,
          content: `<@${lease.botUserId}> count`,
          author: {
            id: authorId,
            username: "Human",
            discriminator: "0",
            bot: false,
          },
          mentions: [
            {
              id: lease.botUserId,
              username: "Synthetic",
              discriminator: "0",
              bot: true,
            },
          ],
          mention_roles: [],
          mention_everyone: false,
          attachments: [],
          embeds: [],
        },
      ]);
      Reflect.apply(client.emit, client, [Events.MessageCreate, msg]);
    },
    command(
      index: number,
      root: string,
      now = Date.now(),
      authorId = user,
      topLevel = false,
    ) {
      const record = clients[index],
        { client, lease } = record;
      const interaction = Reflect.construct(ChatInputCommandInteraction, [
        client,
        {
          id: ((BigInt(now - 1420070400000) << 22n) + 1n).toString(),
          application_id: lease.applicationId,
          type: 2,
          guild_id: guild,
          channel: { id: channel, type: 0 },
          token: "synthetic-private-interaction",
          entitlements: [],
          version: 1,
          locale: "en-US",
          guild_locale: "en-US",
          app_permissions: "19456",
          authorizing_integration_owners: { "0": guild },
          member: {
            user: {
              id: authorId,
              username: "Human",
              discriminator: "0",
              bot: false,
            },
            roles: [],
            permissions: "2147483648",
          },
          data: {
            id: commandId,
            name: root,
            type: 1,
            guild_id: guild,
            options: topLevel
              ? [{ name: "amount", type: 4, value: 2 }]
              : [
                  {
                    name: "count",
                    type: 1,
                    options: [{ name: "amount", type: 4, value: 2 }],
                  },
                ],
          },
        },
      ]);
      Object.defineProperties(interaction, {
        deferReply: {
          value: async (value: unknown) => {
            record.defers.push(value);
          },
        },
        editReply: {
          value: async (value: unknown) => {
            record.edits.push(value);
          },
        },
      });
      Reflect.apply(client.emit, client, [
        Events.InteractionCreate,
        interaction,
      ]);
    },
  };
}
export async function trustedPlatformFixture(
  options: {
    executor?: Executor;
    ownerId?: string;
    projectId?: string;
    configure?: (
      base: DiscordPlatformRuntimeOptions,
      broker: Broker,
      sdk: ReturnType<typeof trustedDiscordClients>,
    ) => DiscordPlatformRuntimeOptions;
  } = {},
) {
  const root = mkdtempSync(join(tmpdir(), "trusted-discord-root-"));
  const scope = {
    ownerId: options.ownerId ?? "owner-a",
    projectId: options.projectId ?? randomUUID(),
  };
  const other = { ownerId: scope.ownerId, projectId: randomUUID() };
  const allowances = [scope, other].map((s, index) => ({
    owner: s.ownerId,
    bot: s.projectId,
    guildId: index ? guild2 : guild,
    channelIds: [index ? channel2 : channel],
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  }));
  const directory = join(root, "broker");
  const executor = options.executor ?? {
    kind: "test-only" as const,
    image: "sha256:" + "a".repeat(64),
    execute: async () => ({ actions: [] }),
  };
  let broker = new Broker(directory, executor, allowances);
  let platform!: DiscordPlatformRuntime,
    server!: Awaited<ReturnType<typeof listenControl>>,
    backend!: EncryptedSqliteSecretBackend;
  const sdk = trustedDiscordClients(),
    socket = join(root, "runner.sock"),
    endpoint = new RestrictedDiscordPlatformClient(socket, { approved: true });
  async function start() {
    backend = new EncryptedSqliteSecretBackend(broker.db, Buffer.alloc(32, 7));
    const base: DiscordPlatformRuntimeOptions = {
      secretBackend: backend,
      reservedApplicationIds: [],
      createClient: sdk.factory,
      provider: {
        verify: async (token, applicationId) => {
          if (!token.startsWith("synthetic-"))
            throw Error("Only synthetic fixtures admitted");
          return {
            applicationId,
            botUserId: applicationId,
            installable: true,
            brand: {
              displayName: "Synthetic",
              applicationName: "Synthetic app",
              avatarUrl: null,
            },
          };
        },
        installation: async () => ({ status: "ready" }),
      },
    };
    platform = new DiscordPlatformRuntime(
      broker,
      options.configure?.(base, broker, sdk) ?? base,
    );
    await platform.reconcile();
    server = await listenControl(broker, socket, platform);
  }
  async function stop() {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await platform.close();
    backend.close();
    await broker.close();
  }
  try {
    await start();
  } catch (error) {
    await broker.close();
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    root,
    scope,
    other,
    sdk,
    endpoint,
    image: executor.image,
    get broker() {
      return broker;
    },
    get platform() {
      return platform;
    },
    async restart() {
      await stop();
      broker = new Broker(directory, executor, allowances);
      await start();
    },
    async close() {
      await stop();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
