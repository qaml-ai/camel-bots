import { privateFilePermissions } from "./private-file.ts";
// Trusted web-to-runner IPC. Host Unix permissions are the authentication
// boundary; generated Workers have neither this socket nor a network route.
import { request } from "node:http";
import { lstatSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { z } from "zod";
import { ProjectScope, Snowflake } from "./discord-capabilities.ts";
import { OngoingInstallationPolicies } from "./discord-installation-policy.ts";
import { PrivilegedIntentApproval } from "./discord-intent-approval.ts";
import { PROFILE_BODY_LIMIT } from "./byob-profile.ts";

export const DiscordPlatformRpcRequest = z
  .object({
    method: z.enum([
      "features",
      "directory.channels",
      "identity.list",
      "identity.connect",
      "identity.rotate",
      "identity.disconnect",
      "identity.readiness",
      "identity.profile",
      "selection.get",
      "selection.set",
      "binding.list",
      "binding.proof",
      "binding.bind",
      "binding.disconnect",
      "project.fence",
      "guild.authorize",
      "commands.plan",
      "commands.register",
    ]),
    scope: ProjectScope.optional(),
    payload: z.unknown().optional(),
  })
  .strict()
  .superRefine((input, context) => {
    if ((input.method === "features") === Boolean(input.scope))
      context.addIssue({
        code: "custom",
        message: "Private operation scope differs",
      });
    if (input.method === "features" && input.payload !== undefined)
      context.addIssue({
        code: "custom",
        message: "Feature query payload denied",
      });
  });
export type DiscordPlatformRpcRequest = z.infer<
  typeof DiscordPlatformRpcRequest
>;
export interface DiscordPlatformEndpoint {
  call(input: DiscordPlatformRpcRequest): Promise<unknown>;
  // Runner composition only; not exposed through the public metadata RPC.
  publishCommands?(
    scope: import("./discord-capabilities.ts").ProjectScope,
    releaseHash: string,
  ): import("./domain.ts").CommandSyncStatus;
  commandStatus?(
    scope: import("./discord-capabilities.ts").ProjectScope,
  ): import("./domain.ts").CommandSyncStatus | undefined;
}
export function discordPlatformRequestLimit(input: DiscordPlatformRpcRequest) {
  return input.method === "identity.profile" ? PROFILE_BODY_LIMIT : 8192;
}
export const DiscordPlatformApproval = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    managed: z.literal(true),
    byob: z.boolean(),
    commands: z.boolean(),
    commandRegistrationApproved: z.boolean().default(false),
    applicationId: Snowflake,
    botUserId: Snowflake,
    managedIdentityId: z.string().uuid(),
    sandboxImage: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    credentialGeneration: z.number().int().positive(),
    privilegedIntents: z.array(PrivilegedIntentApproval).max(16).default([]),
    ongoingInstallations: OngoingInstallationPolicies,
    bindingLeaseSeconds: z.number().int().min(1).max(86400).default(300),
    runnerSocket: z.literal("/run/camel-bots/runner.sock"),
    vaultCredential: z.literal("discord-vault.key").optional(),
  })
  .strict()
  .superRefine((a, context) => {
    if (
      new Set(a.privilegedIntents.map((i) => i.identityId)).size !==
      a.privilegedIntents.length
    )
      context.addIssue({
        code: "custom",
        message: "Duplicate privileged intent authority",
      });
    if (a.commands !== a.commandRegistrationApproved)
      context.addIssue({
        code: "custom",
        message: "Explicit command registration approval required",
      });
    if (a.byob !== Boolean(a.vaultCredential))
      context.addIssue({
        code: "custom",
        message: "Approved BYOB vault credential required",
      });
  });
export type DiscordPlatformApproval = z.infer<typeof DiscordPlatformApproval>;
export function readDiscordPlatformApproval(path: string) {
  if (!path.startsWith("/") || resolve(path) !== path)
    throw Error("Private Discord platform approval required");
  const info = lstatSync(path);
  if (info.size > 8192 || !privateFilePermissions(path, info))
    throw Error("Private Discord platform approval required");
  return DiscordPlatformApproval.parse(JSON.parse(readFileSync(path, "utf8")));
}

export function assertPublicDiscordResult(value: unknown, depth = 0): void {
  if (depth > 12) throw Error("Private Discord response depth exceeded");
  if (!value || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value)) {
    if (
      /^(?:token|access_token|refresh_token|secretRef|credential|credentials|ownerId)$/i.test(
        key,
      )
    )
      throw Error("Private Discord response denied");
    assertPublicDiscordResult(item, depth + 1);
  }
}
export class RestrictedDiscordPlatformClient implements DiscordPlatformEndpoint {
  constructor(
    private socket: string,
    options: { approved: true },
  ) {
    if (
      options?.approved !== true ||
      !socket.startsWith("/") ||
      resolve(socket) !== socket
    )
      throw Error("Approved private runner socket required");
  }
  call(raw: DiscordPlatformRpcRequest): Promise<unknown> {
    try {
      const input = DiscordPlatformRpcRequest.parse(raw);
      const info = lstatSync(this.socket);
      if (!info.isSocket() || (info.mode & 0o007) !== 0)
        throw Error("Private runner socket required");
      const body = JSON.stringify(input);
      if (Buffer.byteLength(body) > discordPlatformRequestLimit(input))
        throw Error("Private request limit");
      return new Promise((resolveResult, reject) => {
        let settled = false;
        const refuse = () => {
          if (settled) return;
          settled = true;
          reject(Error("Private Discord runner operation unavailable"));
        };
        const call = request(
          {
            agent: false,
            socketPath: this.socket,
            path: "/discord-platform",
            method: "POST",
            headers: {
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body),
            },
          },
          (response) => {
            let output = "";
            response.on("aborted", refuse);
            response.on("error", refuse);
            response.on("data", (chunk) => {
              output += chunk;
              if (Buffer.byteLength(output) > 32768) call.destroy();
            });
            response.on("end", () => {
              if (settled) return;
              try {
                if (response.statusCode !== 200) throw Error();
                const result = JSON.parse(output);
                assertPublicDiscordResult(result);
                settled = true;
                resolveResult(result);
              } catch {
                refuse();
              }
            });
          },
        );
        const timeout = setTimeout(() => call.destroy(), 15000);
        call.on("close", () => clearTimeout(timeout));
        call.on("error", refuse);
        call.end(body);
      });
    } catch {
      return Promise.reject(
        Error("Private Discord runner operation unavailable"),
      );
    }
  }
}
