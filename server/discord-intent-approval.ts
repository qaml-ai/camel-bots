import { z } from "zod";
import { GatewayIntentBits } from "discord.js";
import { Snowflake, type RoutingIdentity } from "./discord-capabilities.ts";

// These attestations come only from the private, reviewed runner config.
// Neither OAuth query hints, BYOB requests nor generated code can supply them.
export const PrivilegedIntentApproval = z
  .object({
    applicationId: Snowflake,
    identityId: z.string().uuid(),
    credentialGeneration: z.number().int().positive(),
    discordApproved: z.literal(true),
    operatorApproved: z.literal(true),
    evidence: z.string().regex(/^review:[a-zA-Z0-9][a-zA-Z0-9._/-]{1,120}$/),
    expiresAt: z.iso.datetime(),
    guildMembers: z.boolean().default(false),
    messageContent: z.boolean().default(false),
  })
  .strict();
export type PrivilegedIntentApproval = z.infer<typeof PrivilegedIntentApproval>;
export function approvedPrivilegedIntents(
  approvals: readonly PrivilegedIntentApproval[],
  identity: Pick<
    RoutingIdentity,
    "identityId" | "applicationId" | "credentialGeneration"
  >,
  now = Date.now(),
) {
  const approval = approvals.find(
    (a) =>
      a.identityId === identity.identityId &&
      a.applicationId === identity.applicationId &&
      a.credentialGeneration === identity.credentialGeneration &&
      Date.parse(a.expiresAt) > now,
  );
  return {
    guildMembers: approval?.guildMembers === true,
    messageContent: approval?.messageContent === true,
  };
}
export function discordGatewayIntents(
  privateBot: boolean,
  approval = { guildMembers: false, messageContent: false },
) {
  return [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.GuildMessageReactions,
    ...(privateBot ? [GatewayIntentBits.DirectMessages] : []),
    ...(approval.guildMembers ? [GatewayIntentBits.GuildMembers] : []),
    ...(approval.messageContent ? [GatewayIntentBits.MessageContent] : []),
  ];
}
