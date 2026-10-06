import { z } from "zod";

export const DiscordSnowflake = z.string().regex(/^\d{17,20}$/);
// Trusted control-plane data only. Never serialize this schema directly to a
// browser, model, source workspace, normalized event or routing record.
export const DiscordIdentitySchema = z
  .object({
    identityId: z.string().uuid(),
    ownerId: z.string().min(1).max(100).nullable(),
    kind: z.enum(["managed", "byob"]),
    applicationId: DiscordSnowflake,
    botUserId: DiscordSnowflake,
    status: z.enum(["pending", "ready", "revoked"]),
    credentialGeneration: z.number().int().positive(),
    secretRef: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9:_-]+$/)
      .optional(),
  })
  .strict()
  .superRefine((identity, ctx) => {
    if (identity.kind === "byob" && identity.ownerId === null)
      ctx.addIssue({
        code: "custom",
        path: ["ownerId"],
        message: "Private identities require an owner",
      });
  });
export type DiscordIdentity = z.infer<typeof DiscordIdentitySchema>;
export type BotIdentity = DiscordIdentity;
export const BotIdentitySchema = DiscordIdentitySchema;
export type IdentityBrand = {
  displayName: string;
  avatarUrl: string | null;
  applicationName: string;
};
export type PublicBotIdentity = Omit<BotIdentity, "ownerId" | "secretRef"> &
  IdentityBrand;
export function publicBotIdentity(
  identity: BotIdentity,
  brand: IdentityBrand,
): PublicBotIdentity {
  return {
    identityId: identity.identityId,
    kind: identity.kind,
    applicationId: identity.applicationId,
    botUserId: identity.botUserId,
    status: identity.status,
    credentialGeneration: identity.credentialGeneration,
    displayName: brand.displayName,
    avatarUrl: brand.avatarUrl,
    applicationName: brand.applicationName,
  };
}
export type IdentityScope = Pick<
  BotIdentity,
  "identityId" | "ownerId" | "applicationId" | "credentialGeneration"
>;
export type IdentityLease = Pick<
  BotIdentity,
  "identityId" | "applicationId" | "credentialGeneration"
>;
