import { z } from "zod";
import { boundedJson, discordOwner } from "./auth-discord.ts";
import {
  DiscordSnowflake as Snowflake,
  type IdentityBrand,
} from "./bot-identity.ts";
import { PrivateBotToken } from "./byob-vault.ts";
import type { ByobProfileUpdater } from "./byob-profile.ts";
const Name = z
    .string()
    .min(1)
    .max(100)
    .regex(/^[^\r\n\0]+$/),
  Hash = z
    .string()
    .regex(/^(?:a_)?[a-f0-9]{32}$/)
    .nullable();
const User = z.object({
  id: Snowflake,
  bot: z.literal(true),
  username: Name,
  avatar: Hash,
});
const Application = z.object({
  id: Snowflake,
  name: Name,
  bot: z.object({ id: Snowflake }).optional(),
  owner: z.object({ id: Snowflake }).optional(),
  team: z
    .object({
      id: Snowflake,
      owner_user_id: Snowflake,
      members: z
        .array(
          z.object({
            membership_state: z.number().int(),
            team_id: Snowflake,
            user: z.object({ id: Snowflake }),
            role: z.string().optional(),
          }),
        )
        .max(100),
    })
    .nullable()
    .optional(),
  bot_require_code_grant: z.boolean(),
  integration_types_config: z.record(z.string(), z.unknown()).optional(),
});
export type VerifiedApplication = {
  applicationId: string;
  botUserId: string;
  brand: IdentityBrand;
  installable: boolean;
};
export type InstallationReadiness = {
  status:
    "ready" | "needs-install" | "needs-permissions" | "revoked" | "unavailable";
  installable?: boolean;
  brand?: IdentityBrand;
};
export interface ByobProvider {
  profile?: ByobProfileUpdater;
  verify(
    token: string,
    applicationId: string,
    ownerId: string,
  ): Promise<VerifiedApplication>;
  installation(
    token: string,
    applicationId: string,
    botUserId: string,
    ownerId: string,
    guildId: string,
    channelId: string,
  ): Promise<InstallationReadiness>;
}
class ProviderStatus extends Error {
  constructor(readonly code: number) {
    super("Discord verification unavailable");
  }
}
class VerificationFailure extends Error {
  constructor(readonly kind: "revoked" | "unavailable") {
    super(
      "Discord application, token and account ownership could not be verified",
    );
  }
}
const Bits = z.string().regex(/^\d{1,40}$/),
  Role = z.object({ id: Snowflake, permissions: Bits });
const Member = z.object({
  user: z.object({ id: Snowflake }),
  roles: z.array(Snowflake).max(250),
  communication_disabled_until: z.string().nullable().optional(),
});
const Guild = z.object({
  id: Snowflake,
  owner_id: Snowflake,
  roles: z.array(Role).max(250),
});
const Channel = z.object({
  id: Snowflake,
  guild_id: Snowflake,
  type: z.literal(0),
  permission_overwrites: z
    .array(
      z.object({
        id: Snowflake,
        type: z.union([z.literal(0), z.literal(1)]),
        allow: Bits,
        deny: Bits,
      }),
    )
    .max(1000),
});
type GuildData = z.infer<typeof Guild>;
type MemberData = z.infer<typeof Member>;
type ChannelData = z.infer<typeof Channel>;
export function channelPermissions(
  guild: GuildData,
  member: MemberData,
  channel: ChannelData,
) {
  if (member.user.id === guild.owner_id) return (1n << 64n) - 1n;
  const everyone = guild.roles.find((r) => r.id === guild.id);
  if (!everyone) throw Error("Missing base role");
  let bits = BigInt(everyone.permissions);
  for (const id of member.roles) {
    const role = guild.roles.find((r) => r.id === id);
    if (!role) throw Error("Missing member role");
    bits |= BigInt(role.permissions);
  }
  if (bits & 8n) return (1n << 64n) - 1n;
  const apply = (allow: bigint, deny: bigint) => {
    bits = (bits & ~deny) | allow;
  };
  const base = channel.permission_overwrites.find(
    (r) => r.type === 0 && r.id === guild.id,
  );
  if (base) apply(BigInt(base.allow), BigInt(base.deny));
  let allow = 0n,
    deny = 0n;
  for (const rule of channel.permission_overwrites)
    if (
      rule.type === 0 &&
      rule.id !== guild.id &&
      member.roles.includes(rule.id)
    ) {
      allow |= BigInt(rule.allow);
      deny |= BigInt(rule.deny);
    }
  apply(allow, deny);
  const user = channel.permission_overwrites.find(
    (r) => r.type === 1 && r.id === member.user.id,
  );
  if (user) apply(BigInt(user.allow), BigInt(user.deny));
  if (
    member.communication_disabled_until &&
    Date.parse(member.communication_disabled_until) > Date.now()
  )
    bits &= ~2048n;
  return bits;
}
export function discordByobProvider(
  request: typeof fetch = fetch,
): ByobProvider {
  async function get(path: string, token: string) {
    const response = await request("https://discord.com/api/v10" + path, {
      method: "GET",
      redirect: "error",
      signal: AbortSignal.timeout(10000),
      headers: { Authorization: "Bot " + token },
    });
    if (!response.ok) throw new ProviderStatus(response.status);
    return boundedJson(response, 256 * 1024);
  }
  async function verify(
    token: string,
    applicationId: string,
    ownerId: string,
  ): Promise<VerifiedApplication> {
    try {
      PrivateBotToken.parse(token);
      Snowflake.parse(applicationId);
      const app = Application.parse(await get("/applications/@me", token)),
        user = User.parse(await get("/users/@me", token));
      if (app.name.includes(token) || user.username.includes(token))
        throw new VerificationFailure("unavailable");
      if (app.id !== applicationId || !app.bot || app.bot.id !== user.id)
        throw new VerificationFailure("revoked");
      let allowed = false;
      if (app.team) {
        allowed =
          discordOwner(app.team.owner_user_id) === ownerId ||
          app.team.members.some(
            (m) =>
              m.team_id === app.team!.id &&
              m.membership_state === 2 &&
              ["admin", "developer"].includes(m.role || "") &&
              discordOwner(m.user.id) === ownerId,
          );
      } else allowed = !!app.owner && discordOwner(app.owner.id) === ownerId;
      if (!allowed) throw new VerificationFailure("revoked");
      return {
        applicationId: app.id,
        botUserId: user.id,
        brand: {
          displayName: user.username,
          applicationName: app.name,
          avatarUrl: user.avatar
            ? `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`
            : null,
        },
        installable:
          !app.bot_require_code_grant &&
          (!app.integration_types_config ||
            "0" in app.integration_types_config),
      };
    } catch (error) {
      throw new VerificationFailure(
        error instanceof VerificationFailure
          ? error.kind
          : error instanceof ProviderStatus && error.code === 401
            ? "revoked"
            : "unavailable",
      );
    }
  }
  return {
    verify,
    async installation(
      token,
      applicationId,
      botUserId,
      ownerId,
      guildId,
      channelId,
    ) {
      let verified: VerifiedApplication | undefined;
      try {
        // Refresh ownership/application proof, not merely possession of an old
        // token. Team removals/transfers cannot preserve authority indefinitely.
        const app = await verify(token, applicationId, ownerId);
        verified = app;
        if (app.botUserId !== botUserId) return { status: "revoked" };
        Snowflake.parse(guildId);
        Snowflake.parse(channelId);
        const guild = Guild.parse(await get(`/guilds/${guildId}`, token));
        if (guild.id !== guildId) throw Error();
        const member = Member.parse(
          await get(`/guilds/${guildId}/members/${botUserId}`, token),
        );
        if (member.user.id !== botUserId) throw Error();
        const channel = Channel.parse(
          await get(`/channels/${channelId}`, token),
        );
        if (channel.guild_id !== guildId || channel.id !== channelId)
          throw Error();
        return {
          installable: app.installable,
          brand: app.brand,
          status:
            (channelPermissions(guild, member, channel) & 3072n) === 3072n
              ? "ready"
              : "needs-permissions",
        };
      } catch (error) {
        if (error instanceof VerificationFailure) return { status: error.kind };
        if (error instanceof ProviderStatus) {
          if (error.code === 401) return { status: "revoked" };
          if (error.code === 403 || error.code === 404)
            return {
              status: "needs-install",
              installable: verified?.installable,
              brand: verified?.brand,
            };
        }
        return { status: "unavailable" };
      }
    },
  };
}
export function byobInstallUrl(applicationId: string, guildId: string) {
  Snowflake.parse(applicationId);
  Snowflake.parse(guildId);
  return (
    "https://discord.com/oauth2/authorize?" +
    new URLSearchParams({
      client_id: applicationId,
      scope: "bot applications.commands",
      permissions: "3072",
      integration_type: "0",
      guild_id: guildId,
      disable_guild_select: "true",
    })
  );
}
