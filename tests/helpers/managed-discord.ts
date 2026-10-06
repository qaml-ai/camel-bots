import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  CommandManifest,
  CommandEvent,
  MessageEvent,
  type ProjectScope,
  type RoutingIdentity,
} from "../../server/discord-capabilities.ts";
import {
  DiscordRouting,
  type BindingSelection,
  type RoutingAuthority,
} from "../../runner/discord-routing.ts";
import { DiscordActions } from "../../runner/discord-actions.ts";

export const guild = "1556799757756661770",
  channel = "1556799758314635327",
  guild2 = "1556799757756661771",
  channel2 = "1556799758314635328",
  user = "1556799758314635331",
  commandId = "1556799758314635400";
export const manifest = CommandManifest.parse({
  version: 1,
  commands: [
    {
      name: "count",
      description: "Count visits",
      options: [
        {
          name: "amount",
          type: "integer",
          description: "Amount",
          required: true,
        },
        { name: "target", type: "user", description: "Target" },
      ],
      memberPermissions: "0",
      ephemeral: true,
    },
  ],
});
export function fixture() {
  const root = mkdtempSync(join(tmpdir(), "managed-discord-")),
    path = join(root, "registry.sqlite");
  let db = new DatabaseSync(path),
    clock = Date.now(),
    generation = 1,
    status: RoutingIdentity["status"] = "ready",
    releaseHash = "a".repeat(64),
    perms = "2147503104";
  const scope = { ownerId: "owner-a", projectId: randomUUID() },
    other = { ownerId: "owner-b", projectId: randomUUID() },
    identityId = randomUUID(),
    allowed = new Set<string>([scope.projectId, other.projectId]);
  const identity = (): RoutingIdentity => ({
    identityId,
    kind: "managed",
    applicationId: "1556799758314635330",
    botUserId: "1556799758314635330",
    status,
    credentialGeneration: generation,
  });
  const authority: RoutingAuthority = {
    projectActive: (s) =>
      allowed.has(s.projectId) &&
      ((s.ownerId === "owner-a" && s.projectId === scope.projectId) ||
        (s.ownerId === "owner-b" && s.projectId === other.projectId)),
    releaseHash: () => releaseHash,
    releaseManifest: () => manifest,
    identity: (_s, id) => {
      if (id !== identityId) throw Error("Unknown identity");
      return identity();
    },
    verifyInstallation: async (_s, _i, g, cs) => ({
      expiresAt: clock + 3600000,
      channels: cs.map((c) => ({
        guildId: g,
        channelId: c,
        type: "guild-text",
        permissions: perms,
      })),
    }),
    channelPermissions: async () => perms,
  };
  let routing = new DiscordRouting(db, authority, () => clock),
    actions = new DiscordActions(routing);
  const api = {
    root,
    path,
    scope,
    other,
    identityId,
    identity,
    authority,
    get db() {
      return db;
    },
    get routing() {
      return routing;
    },
    get actions() {
      return actions;
    },
    now: () => clock,
    advance: (n: number) => {
      clock += n;
    },
    rotate: () => {
      generation++;
    },
    revokeIdentity: () => {
      status = "revoked";
    },
    setPermissions: (p: string) => {
      perms = p;
    },
    setRelease: (s: string) => {
      releaseHash = s;
    },
    deleteProject: () => {
      allowed.delete(scope.projectId);
      routing.fenceProject(scope);
    },
    async bind(
      s: ProjectScope = scope,
      selection: Partial<BindingSelection> = {},
    ) {
      return routing.bind(
        s,
        await routing.issueBindingProof(s, {
          identityId,
          guildId: guild,
          channelIds: [channel],
          defaultMessages: true,
          ...selection,
        }),
      );
    },
    async command(
      s: ProjectScope = scope,
      selection: Partial<BindingSelection> = {},
    ) {
      const b = await this.bind(s, selection),
        p = routing.planCommands(s, b.bindingId, manifest, releaseHash);
      await routing.registerCommands(s, b.bindingId, p.digest, async () => ({
        commandId,
      }));
      return b;
    },
    commandEvent(
      b: Awaited<ReturnType<typeof this.bind>>,
      id = "1556799758314635500",
    ) {
      return CommandEvent.parse({
        version: 2,
        kind: "discord.command",
        id,
        identityId,
        applicationId: identity().applicationId,
        credentialGeneration: generation,
        bindingId: b.bindingId,
        releaseHash,
        guildId: b.guildId,
        channelId: b.channelIds[0],
        authorId: user,
        author: "Display name",
        command: "count",
        arguments: { amount: 2 },
      });
    },
    messageEvent(
      b: Awaited<ReturnType<typeof this.bind>>,
      id = "1556799758314635501",
    ) {
      return MessageEvent.parse({
        version: 2,
        kind: "discord.message",
        id,
        identityId,
        applicationId: identity().applicationId,
        credentialGeneration: generation,
        bindingId: b.bindingId,
        releaseHash,
        guildId: b.guildId,
        channelId: b.channelIds[0],
        authorId: user,
        author: "Display name",
        text: "hello",
        mentioned: true,
      });
    },
    restart() {
      db.close();
      db = new DatabaseSync(path);
      routing = new DiscordRouting(db, authority, () => clock);
      actions = new DiscordActions(routing);
    },
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
  return api;
}
