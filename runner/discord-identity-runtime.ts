import { Client, Events, ChannelType, Partials } from "discord.js";
import { discordGatewayIntents } from "../server/discord-intent-approval.ts";
import type {
  IdentityRuntime,
  IdentityRuntimeIdentity,
} from "../server/byob-service.ts";
import {
  RoutingIdentity,
  type ProjectScope,
} from "../server/discord-capabilities.ts";
import {
  attachCapabilityGateway,
  registerGuildCommands,
  type CapabilityGateway,
} from "./discord-gateway.ts";

export type RuntimeLease = Readonly<IdentityRuntimeIdentity>;
export type DiscordIdentityRuntimeOptions = {
  // Identity-level durable authority, independent of any one project binding.
  // Project deletion is checked separately by the capability routing registry.
  isCurrent(lease: RuntimeLease): boolean;
  capability?: Omit<CapabilityGateway, "identity">;
  reportCredentialRevocation?(lease: RuntimeLease): Promise<unknown>;
  createClient?(
    options: ConstructorParameters<typeof Client>[0],
    lease: RuntimeLease,
    signal: AbortSignal,
  ): Client;
  operationTimeoutMs?: number;
  privilegedEventApproval?(identity: RuntimeLease): {
    guildMembers: boolean;
    messageContent: boolean;
  };
};
type Connection = {
  lease: RuntimeLease;
  routingLease: Readonly<RoutingIdentity>;
  client: Client;
  cancellation: AbortController;
  connected: boolean;
  retired: boolean;
  detach(): void;
  drainGateway(): Promise<void>;
  commandEffects: Set<Promise<unknown>>;
  destroying?: Promise<void>;
};
const StartupIdentity = RoutingIdentity.omit({ status: true });

export async function readDiscordChannelPermissions(
  client: Client,
  lease: RuntimeLease,
  guildId: string,
  channelId: string,
  available: () => boolean,
) {
  const live = () =>
    available() &&
    client.isReady() &&
    client.application?.id === lease.applicationId &&
    client.user?.id === lease.botUserId;
  if (!live()) throw Error("Discord transport unavailable");
  const channel = await client.channels.fetch(channelId, { force: true });
  if (
    !live() ||
    !channel ||
    channel.id !== channelId ||
    channel.type !== ChannelType.GuildText ||
    channel.guildId !== guildId ||
    channel.guild.id !== guildId
  )
    throw Error("Discord channel identity differs");
  const member = await channel.guild.members.fetchMe({ force: true });
  if (!live() || member.id !== lease.botUserId)
    throw Error("Discord member identity differs");
  const permissions = channel.permissionsFor(member);
  if (!permissions) throw Error("Discord permissions unavailable");
  return permissions.bitfield.toString();
}

export async function readDiscordDirectory(
  client: Client,
  lease: RuntimeLease,
  guildId: string,
  available: () => boolean,
) {
  const live = () =>
    available() &&
    client.isReady() &&
    client.application?.id === lease.applicationId &&
    client.user?.id === lease.botUserId;
  if (!live()) throw Error("Discord transport unavailable");
  const guild = await client.guilds.fetch(guildId);
  if (!live() || guild.id !== guildId) throw Error("Discord server differs");
  const member = await guild.members.fetchMe({ force: true });
  if (!live() || member.id !== lease.botUserId)
    throw Error("Discord member differs");
  const channels = await guild.channels.fetch();
  if (!live() || channels.size > 500)
    throw Error("Discord channel listing unavailable");
  const result = [];
  for (const channel of channels.values()) {
    if (
      !channel ||
      channel.type !== ChannelType.GuildText ||
      channel.guildId !== guildId
    )
      continue;
    const permissions = channel.permissionsFor(member);
    if (!permissions || (permissions.bitfield & 3072n) !== 3072n) continue;
    if (
      !/^\d{17,20}$/.test(channel.id) ||
      !channel.name ||
      channel.name.length > 100
    )
      throw Error("Discord channel listing invalid");
    result.push({ id: channel.id, name: channel.name });
  }
  if (!live() || Buffer.byteLength(JSON.stringify(result)) > 24000)
    throw Error("Discord channel listing limit");
  return result.sort(
    (a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id),
  );
}

// Construct only in the trusted credential-consuming runner. An application
// process may inject IdentityRuntime over an approved bridge, but must never
// instantiate this Client factory or receive a Gateway credential itself.
export class DiscordIdentityRuntime implements IdentityRuntime {
  private floors = new Map<string, number>();
  private connections = new Map<string, Connection>();
  private retained = new Set<Connection>();
  private queues = new Map<string, Promise<unknown>>();
  private pending = new Map<string, number>();
  private closed = false;
  private timeout: number;
  constructor(private options: DiscordIdentityRuntimeOptions) {
    if (typeof options.isCurrent !== "function")
      throw Error("Trusted durable identity authority required");
    this.timeout = options.operationTimeoutMs ?? 5000;
    if (
      !Number.isInteger(this.timeout) ||
      this.timeout < 1 ||
      this.timeout > 30000
    )
      throw Error("Bounded runtime timeout required");
  }
  private durable(lease: RuntimeLease) {
    try {
      return this.options.isCurrent(lease) === true;
    } catch {
      return false;
    }
  }
  private admitted(lease: RuntimeLease) {
    return (
      !this.closed &&
      lease.credentialGeneration >= (this.floors.get(lease.identityId) ?? 1) &&
      this.durable(lease)
    );
  }
  private current(connection: Connection) {
    return (
      !connection.retired &&
      this.connections.get(connection.lease.identityId) === connection &&
      this.admitted(connection.lease)
    );
  }
  private live(connection: Connection) {
    return (
      this.current(connection) &&
      connection.connected &&
      connection.client.isReady() &&
      connection.client.application?.id === connection.lease.applicationId &&
      connection.client.user?.id === connection.lease.botUserId
    );
  }
  private retire(connection: Connection) {
    connection.retired = true;
    connection.connected = false;
    connection.detach();
    connection.cancellation.abort();
  }
  fence(identityId: string, credentialGeneration: number) {
    if (!Number.isSafeInteger(credentialGeneration) || credentialGeneration < 1)
      throw Error("Invalid credential generation");
    if (!this.floors.has(identityId) && this.floors.size >= 160)
      throw Error("Runtime identity capacity reached");
    this.floors.set(
      identityId,
      Math.max(this.floors.get(identityId) ?? 1, credentialGeneration),
    );
    // This happens in the caller's synchronous turn, before queued shutdown.
    for (const connection of this.retained)
      if (
        connection.lease.identityId === identityId &&
        connection.lease.credentialGeneration < credentialGeneration
      )
        this.retire(connection);
  }
  private enqueue<T>(identityId: string, operation: () => Promise<T>) {
    const count = this.pending.get(identityId) ?? 0;
    if (count >= 16)
      return Promise.reject(Error("Runtime operation capacity reached"));
    this.pending.set(identityId, count + 1);
    const result = (this.queues.get(identityId) ?? Promise.resolve())
      .catch(() => {})
      .then(operation);
    const tail = result
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        const next = (this.pending.get(identityId) ?? 1) - 1;
        if (next) this.pending.set(identityId, next);
        else this.pending.delete(identityId);
        if (this.queues.get(identityId) === tail)
          this.queues.delete(identityId);
      });
    this.queues.set(identityId, tail);
    return result;
  }
  private bounded<T>(
    operation: Promise<T>,
    signal?: AbortSignal,
    onCancellation?: () => void,
  ): Promise<T> {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        onCancellation?.();
        finish(false);
      };
      const timer = setTimeout(cancel, this.timeout);
      const finish = (success: boolean, value?: T) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        if (success) resolve(value as T);
        else reject(Error("Discord runtime operation unavailable"));
      };
      signal?.addEventListener("abort", cancel, { once: true });
      if (signal?.aborted) cancel();
      operation.then(
        (value) => finish(true, value),
        () => finish(false),
      );
    });
  }
  private destroy(connection: Connection) {
    if (!connection.destroying) {
      const work = this.destroyConnection(connection);
      connection.destroying = work;
      void work.catch(() => {
        if (connection.destroying === work) delete connection.destroying;
      });
    }
    return connection.destroying;
  }
  private async destroyConnection(connection: Connection) {
    this.retire(connection);
    await connection.drainGateway();
    await Promise.all(
      [...connection.commandEffects].map((work) => work.catch(() => {})),
    );
    await this.bounded(
      Promise.resolve().then(() => connection.client.destroy()),
    );
    this.retained.delete(connection);
    if (this.connections.get(connection.lease.identityId) === connection)
      this.connections.delete(connection.lease.identityId);
  }
  private report(connection: Connection, error: unknown) {
    const e = error as { status?: unknown; code?: unknown } | null;
    if (
      !this.current(connection) ||
      !e ||
      !(e.status === 401 || e.code === 4004 || e.code === "TokenInvalid")
    )
      return;
    const lease = connection.lease;
    this.fence(lease.identityId, lease.credentialGeneration + 1);
    // The callback must also compare-and-fence the reported durable generation.
    // Do not await it inside a start queue: the service may enqueue stop here.
    if (this.options.reportCredentialRevocation)
      void this.bounded(
        Promise.resolve().then(() =>
          this.options.reportCredentialRevocation!(lease),
        ),
      ).catch(() => {});
    void this.stop(lease.identityId, lease.credentialGeneration + 1).catch(
      () => {},
    );
  }
  async start(
    identity: IdentityRuntimeIdentity,
    credential: <T>(consume: (token: string) => Promise<T>) => Promise<T>,
  ) {
    const lease = Object.freeze(StartupIdentity.parse(identity));
    if (!this.admitted(lease))
      throw Error("Discord identity lease unavailable");
    this.fence(lease.identityId, lease.credentialGeneration);
    return this.enqueue(lease.identityId, async () => {
      if (!this.admitted(lease))
        throw Error("Discord identity lease unavailable");
      if (this.ready(lease.identityId, lease.credentialGeneration)) return;
      for (const old of this.retained)
        if (
          old.lease.identityId === lease.identityId &&
          old.lease.credentialGeneration <= lease.credentialGeneration
        )
          await this.destroy(old);
      if (!this.admitted(lease))
        throw Error("Discord identity lease unavailable");
      const cancellation = new AbortController();
      const client = (
        this.options.createClient ?? ((options) => new Client(options))
      )(
        {
          intents: discordGatewayIntents(
            true,
            this.options.privilegedEventApproval?.(lease),
          ),
          partials: [Partials.Channel],
          rest: { timeout: this.timeout, retries: 0 },
        },
        lease,
        cancellation.signal,
      );
      const connection: Connection = {
        commandEffects: new Set(),
        lease,
        routingLease: Object.freeze(
          RoutingIdentity.parse({ ...lease, status: "ready" }),
        ),
        client,
        cancellation,
        connected: false,
        retired: false,
        detach: () => {},
        drainGateway: async () => {},
      };
      this.connections.set(lease.identityId, connection);
      this.retained.add(connection);
      const ready = () => {
        if (this.current(connection)) connection.connected = client.isReady();
      };
      const disconnect = (event: { code?: number }) => {
        this.report(connection, event);
        connection.connected = false;
      };
      const invalidated = () => {
        connection.connected = false;
      };
      const error = (value: unknown) => this.report(connection, value);
      client.on(Events.ClientReady, ready);
      client.on(Events.ShardReady, ready);
      client.on(Events.ShardResume, ready);
      client.on(Events.ShardDisconnect, disconnect);
      client.on(Events.Invalidated, invalidated);
      client.on(Events.Error, error);
      client.on(Events.ShardError, error);
      const detachGateway = this.options.capability
        ? attachCapabilityGateway(
            client,
            { ...this.options.capability, identity: connection.routingLease },
            () => this.live(connection),
          )
        : Object.assign(() => {}, { drain: async () => {} });
      connection.drainGateway = () => detachGateway.drain();
      connection.detach = () => {
        detachGateway();
        client.off(Events.ClientReady, ready);
        client.off(Events.ShardReady, ready);
        client.off(Events.ShardResume, ready);
        client.off(Events.ShardDisconnect, disconnect);
        client.off(Events.Invalidated, invalidated);
        client.off(Events.ShardError, error);
        // Keep the sanitized error sink until destroy; EventEmitter otherwise
        // throws a late Discord error after cancellation into the host process.
      };
      try {
        await this.bounded(
          credential(async (token) => {
            if (!this.current(connection))
              throw Error("Discord identity lease unavailable");
            try {
              await client.login(token);
            } catch (error) {
              this.report(connection, error);
              throw Error("Discord gateway login failed");
            } finally {
              // A late login completion cannot revive an already fenced Client.
              if (!this.current(connection))
                void this.bounded(
                  Promise.resolve().then(() => client.destroy()),
                ).catch(() => {});
            }
          }),
          cancellation.signal,
        );
        if (!this.current(connection))
          throw Error("Discord identity lease unavailable");
        if (
          client.application?.id !== lease.applicationId ||
          client.user?.id !== lease.botUserId
        )
          throw Error("Discord gateway identity differs");
      } catch {
        await this.destroy(connection).catch(() => {});
        throw Error("Discord identity runtime unavailable");
      }
    });
  }
  stop(identityId: string, credentialGeneration: number) {
    this.fence(identityId, credentialGeneration);
    return this.enqueue(identityId, async () => {
      for (const connection of this.retained)
        if (
          connection.lease.identityId === identityId &&
          connection.lease.credentialGeneration < credentialGeneration
        )
          await this.destroy(connection);
    });
  }
  ready(identityId: string, credentialGeneration: number) {
    const connection = this.connections.get(identityId);
    return (
      !!connection &&
      connection.lease.credentialGeneration === credentialGeneration &&
      this.live(connection)
    );
  }
  connectedIntents(identityId: string, credentialGeneration: number) {
    const connection = this.connections.get(identityId);
    return connection && this.ready(identityId, credentialGeneration)
      ? connection.client.options.intents
      : undefined;
  }
  async channelPermissions(
    identityId: string,
    credentialGeneration: number,
    guildId: string,
    channelId: string,
  ) {
    const connection = this.connections.get(identityId);
    if (!connection || !this.ready(identityId, credentialGeneration))
      throw Error("Discord transport unavailable");
    try {
      return await this.bounded(
        readDiscordChannelPermissions(
          connection.client,
          connection.lease,
          guildId,
          channelId,
          () => this.live(connection),
        ),
        connection.cancellation.signal,
      );
    } catch {
      throw Error("Discord permissions unavailable");
    }
  }
  async directory(
    identityId: string,
    credentialGeneration: number,
    guildId: string,
  ) {
    const connection = this.connections.get(identityId);
    if (!connection || !this.ready(identityId, credentialGeneration))
      throw Error("Discord transport unavailable");
    return this.bounded(
      readDiscordDirectory(connection.client, connection.lease, guildId, () =>
        this.live(connection),
      ),
      connection.cancellation.signal,
    );
  }
  async registerCommands(
    scope: ProjectScope,
    bindingId: string,
    digest: string,
    identityId: string,
    credentialGeneration: number,
  ) {
    return this.enqueue(identityId, async () => {
      const connection = this.connections.get(identityId);
      if (
        !this.options.capability ||
        !connection ||
        !this.ready(identityId, credentialGeneration)
      )
        throw Error("Discord command transport unavailable");
      try {
        const work = registerGuildCommands(
          connection.client,
          this.options.capability.routing,
          scope,
          bindingId,
          digest,
          connection.routingLease,
          () => this.live(connection),
        );
        connection.commandEffects.add(work);
        void work.then(
          () => connection.commandEffects.delete(work),
          () => connection.commandEffects.delete(work),
        );
        return await this.bounded(work, connection.cancellation.signal, () =>
          this.retire(connection),
        );
      } catch {
        // Also fence a timed-out command read: it must not mutate later after
        // callers have already received an uncertain/failed registration.
        if (!this.current(connection))
          void this.destroy(connection).catch(() => {});
        throw Error("Discord command transport unavailable");
      }
    });
  }
  async drainCommands() {
    await Promise.all(
      [...this.retained].flatMap((connection) =>
        [...connection.commandEffects].map((work) => work.catch(() => {})),
      ),
    );
  }
  async close() {
    this.closed = true;
    for (const connection of this.retained) this.retire(connection);
    const identities = new Set(
      [...this.retained].map((c) => c.lease.identityId),
    );
    await Promise.all(
      [...identities].map((id) =>
        this.enqueue(id, async () => {
          for (const connection of this.retained)
            if (connection.lease.identityId === id)
              await this.destroy(connection);
        }),
      ),
    );
  }
}
