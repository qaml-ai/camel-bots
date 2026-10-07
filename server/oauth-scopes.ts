import { z } from "zod";

// OAuth scope tokens are case-sensitive printable ASCII excluding quotes and
// backslashes, separated only by ASCII spaces. Extra grants confer no authority
// here: each caller must still independently verify its user and guild proof.
export const GuildOAuthScopes = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[\x20\x21\x23-\x5B\x5D-\x7E]+$/)
  .refine((value) => {
    const scopes = value.trim().split(/ +/);
    return scopes.includes("identify") && scopes.includes("guilds");
  });
