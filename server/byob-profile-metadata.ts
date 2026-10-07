import { z } from "zod";
import { ProjectScope, RoutingIdentity } from "./discord-capabilities.ts";
import { ProfileBrand } from "./byob-profile.ts";

const Read = z.object({ projectId: z.string().uuid() }).strict();
const PublicProfile = RoutingIdentity.extend({
  kind: z.literal("byob"),
  ...ProfileBrand.shape,
}).strict();
const discordBotUrl = (applicationId: string) =>
  `https://discord.com/developers/applications/${applicationId}/bot`;

export const DiscordProfileMetadata = PublicProfile.extend({
  editInDiscordUrl: z.string().max(100),
})
  .strict()
  .refine(
    (profile) =>
      profile.editInDiscordUrl === discordBotUrl(profile.applicationId),
    "Canonical Discord Bot page required",
  );
export type DiscordProfileMetadata = z.infer<typeof DiscordProfileMetadata>;
export type ListDiscordProfiles = (
  scope: ProjectScope,
) => Promise<DiscordProfileMetadata[]>;

// Accept only an already public, owner-checked BYOB list. Raw identity records,
// managed identities and untrusted URLs fail closed instead of being projected.
export function projectDiscordProfiles(
  input: unknown,
): DiscordProfileMetadata[] {
  try {
    return z
      .array(PublicProfile)
      .max(10)
      .parse(input)
      .map((profile) => ({
        ...profile,
        editInDiscordUrl: discordBotUrl(profile.applicationId),
      }));
  } catch {
    throw Error("Discord profile metadata unavailable");
  }
}

export const byobProfileMetadataTool = {
  name: "camel_list_discord_profiles",
  description:
    "Read your connected private Discord bot profile metadata and current credential generation. No credentials are returned. To edit a name or avatar, open Edit in Discord and use the application's Bot page, or use the signed-in browser profile editor with explicit confirmation.",
  inputSchema: z.toJSONSchema(Read),
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  },
};

// The dispatcher supplies the validated OAuth owner and live authorization
// check. No caller-supplied owner, grant, confirmation or mutation is accepted.
export async function readDiscordProfiles(options: {
  listDiscordProfiles: ListDiscordProfiles;
  ownerId: string;
  input: unknown;
  check(): void;
}): Promise<{ profiles: DiscordProfileMetadata[] }> {
  let scope: ProjectScope;
  try {
    const input = Read.parse(options.input);
    scope = ProjectScope.parse({
      ownerId: options.ownerId,
      projectId: input.projectId,
    });
  } catch {
    throw Error("Invalid Discord profile metadata request");
  }
  options.check();
  const result = await options.listDiscordProfiles(scope);
  options.check();
  try {
    return { profiles: z.array(DiscordProfileMetadata).max(10).parse(result) };
  } catch {
    throw Error("Discord profile metadata unavailable");
  }
}
