import { z } from "zod";
import type { ByobContext } from "./byob-service.ts";
import type { ByobRouteService } from "./byob-routes.ts";
import { ByobProfileInput, ByobProfileResult } from "./byob-profile.ts";
import { assertPublicDiscordResult } from "./discord-platform-rpc.ts";

const Read = z.object({ projectId: z.string().uuid() }).strict();
const Update = z
  .object({
    projectId: z.string().uuid(),
    identityId: z.string().uuid(),
    input: ByobProfileInput,
  })
  .strict();
// Additive adapter only. The MCP owner must explicitly review scope mapping
// and inject live human-grant authorization; no default or new grant is created.
export const byobProfileTools = [
  {
    name: "camel_list_discord_profiles",
    description:
      "Read your connected private bot profile metadata and current credential generation. No credentials are returned.",
    inputSchema: z.toJSONSchema(Read),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  {
    name: "camel_update_discord_profile",
    description:
      "Change your verified private bot name/avatar across Discord. Requires explicit human confirmation and the current generation. Upload image data only. After an uncertain result inspect Discord before retrying; never automatically replay.",
    inputSchema: z.toJSONSchema(Update),
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];
export async function dispatchByobProfileTool(options: {
  name: string;
  input: unknown;
  ownerId: string;
  service: ByobRouteService;
  authorize(action: "read" | "update", context: ByobContext): void;
}) {
  const action =
    options.name === "camel_list_discord_profiles"
      ? "read"
      : options.name === "camel_update_discord_profile"
        ? "update"
        : null;
  if (!action) throw Error("Profile tool unavailable");
  const input =
    action === "read" ? Read.parse(options.input) : Update.parse(options.input);
  const context = { ownerId: options.ownerId, projectId: input.projectId };
  options.authorize(action, context);
  let result: unknown;
  if (action === "read")
    result = (await options.service.list(context))
      .filter((identity) => identity.kind === "byob")
      .map((identity) => ({
        identityId: identity.identityId,
        applicationId: identity.applicationId,
        botUserId: identity.botUserId,
        credentialGeneration: identity.credentialGeneration,
        status: identity.status,
        displayName: identity.displayName,
        applicationName: identity.applicationName,
        avatarUrl: identity.avatarUrl,
      }));
  else {
    const update = Update.parse(input);
    if (!options.service.profile) {
      const identities = await options.service.list(context);
      if (
        !identities.some(
          (identity) =>
            identity.identityId === update.identityId &&
            identity.kind === "byob" &&
            identity.status === "ready",
        )
      )
        throw Error("Private identity unavailable");
      result = { status: "unsupported" };
    } else
      result = ByobProfileResult.parse(
        await options.service.profile(context, update.identityId, update.input),
      );
  }
  options.authorize(action, context);
  assertPublicDiscordResult(result);
  return result;
}
