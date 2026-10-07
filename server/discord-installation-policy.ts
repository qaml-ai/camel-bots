import { z } from "zod";
import {
  ProjectScope,
  RoutingIdentity,
  Snowflake,
  BotAlias,
  EventSubscriptions,
} from "./discord-capabilities.ts";
export const OngoingInstallationPolicy = z
  .object({
    policyId: z.string().uuid(),
    approved: z.literal(true),
    ongoing: z.literal(true),
    evidence: z.string().regex(/^review:[a-zA-Z0-9][a-zA-Z0-9._/-]{1,120}$/),
    humanRevocationPolicy: z.literal("manual-revoke-or-policy-remove"),
    scope: ProjectScope,
    identity: RoutingIdentity.refine((i) => i.status === "ready"),
    guildId: Snowflake,
    channelIds: z
      .array(Snowflake)
      .min(1)
      .max(16)
      .refine((ids) => new Set(ids).size === ids.length),
    alias: BotAlias.optional(),
    defaultMessages: z.boolean(),
    events: EventSubscriptions,
  })
  .strict();
export type OngoingInstallationPolicy = z.infer<
  typeof OngoingInstallationPolicy
>;
export const OngoingInstallationPolicies = z
  .array(OngoingInstallationPolicy)
  .max(16)
  .default([])
  .refine(
    (entries) =>
      new Set(entries.map((e) => e.policyId)).size === entries.length,
    "Duplicate ongoing policy ID",
  );
