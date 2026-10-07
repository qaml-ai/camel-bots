import { z } from "zod";
import type { BotIdentity } from "./bot-identity.ts";
import { validProfileImage } from "./byob-profile-image.ts";

// Product limits, not a claim about Discord's undocumented avatar upload cap.
export const PROFILE_AVATAR_BYTES = 256 * 1024;
export const PROFILE_BODY_LIMIT = 352 * 1024;
const Avatar = z
  .string()
  .max(Math.ceil(PROFILE_AVATAR_BYTES / 3) * 4 + 32)
  .regex(/^data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/)
  .refine((value) => {
    if (
      value.length > Math.ceil(PROFILE_AVATAR_BYTES / 3) * 4 + 32 ||
      !/^data:image\/(?:png|jpeg|gif);base64,[A-Za-z0-9+/]+={0,2}$/.test(value)
    )
      return false;
    const [prefix, encoded] = value.split(",");
    const bytes = Buffer.from(encoded, "base64");
    if (
      !bytes.length ||
      bytes.length > PROFILE_AVATAR_BYTES ||
      bytes.toString("base64") !== encoded
    )
      return false;
    return validProfileImage(prefix, bytes);
  }, "Upload a matching PNG, JPEG or GIF within the avatar limit");
export const ByobProfileInput = z
  .object({
    credentialGeneration: z.number().int().positive(),
    confirm: z.literal(true),
    username: z
      .string()
      .min(2)
      .max(32)
      .refine(
        (name) =>
          name === name.trim() &&
          !/[\x00-\x1f\x7f@#:]/.test(name) &&
          !name.includes("```") &&
          !/discord/i.test(name) &&
          !/^(?:everyone|here)$/i.test(name),
      )
      .optional(),
    avatar: Avatar.nullable().optional(),
  })
  .strict()
  .refine(
    (input) => input.username !== undefined || input.avatar !== undefined,
    "Choose a profile change",
  );
export type ByobProfileInput = z.infer<typeof ByobProfileInput>;
export const ProfileBrand = z
  .object({
    displayName: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[^\r\n\0]+$/),
    applicationName: z
      .string()
      .min(1)
      .max(100)
      .regex(/^[^\r\n\0]+$/),
    avatarUrl: z
      .string()
      .regex(
        /^https:\/\/cdn\.discordapp\.com\/avatars\/[0-9]{17,20}\/(?:a_)?[a-f0-9]{32}\.png\?size=128$/,
      )
      .nullable(),
  })
  .strict();
export const ByobProfileResult = z.discriminatedUnion("status", [
  z.object({ status: z.literal("updated"), brand: ProfileBrand }).strict(),
  z
    .object({
      status: z.literal("rate-limited"),
      retryAfterSeconds: z.number().positive().max(31536000),
    })
    .strict(),
  z
    .object({
      status: z.enum([
        "unsupported",
        "invalid",
        "revoked",
        "unavailable",
        "uncertain",
        "changed",
        "busy",
      ]),
    })
    .strict(),
]);
export type ByobProfileResult = z.infer<typeof ByobProfileResult>;
export type ByobProfileUpdater = (
  token: string,
  identity: Readonly<BotIdentity>,
  input: ByobProfileInput,
  current: () => boolean,
) => Promise<ByobProfileResult>;
