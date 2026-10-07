import { privateFilePermissions } from "../server/private-file.ts";
import { z } from "zod";
import { lstatSync, readFileSync } from "node:fs";
import {
  OngoingHostApproval,
  currentOngoingHost,
  allowanceExpired,
  allowanceWithinHost,
} from "./host-config.ts";
import { Allowance } from "../runner/broker.ts";
import { ProductQuotaPolicy } from "../server/product-quotas.ts";

// Explicit production workload approval, separate from the fixture-only host
// preparation approval. Neither configuration creates resources or credentials.
export const LaunchApproval = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    host: OngoingHostApproval,
    builder: z.literal("camelrun"),
    gateway: z.literal("discord"),
    gatewayApplicationId: z.literal("1556800379226951682"),
    paidInference: z.literal(true),
    sourcePublishing: z.literal(true),
    // Absent keeps the historical pilot limits. Monetary approval is separate.
    productQuotas: ProductQuotaPolicy.optional(),
    sandboxImage: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    infrastructure: z
      .object({
        vpcId: z.string().regex(/^vpc-[a-f0-9]{17}$/),
        publicSubnetIds: z.tuple([
          z.string().regex(/^subnet-[a-f0-9]{17}$/),
          z.string().regex(/^subnet-[a-f0-9]{17}$/),
        ]),
        natGatewayId: z.string().regex(/^nat-[a-f0-9]{17}$/),
        albSecurityGroupId: z.string().regex(/^sg-[a-f0-9]{17}$/),
        albArn: z
          .string()
          .regex(
            /^arn:aws:elasticloadbalancing:us-west-2:904534089871:loadbalancer\/app\/camel-bots-[a-zA-Z0-9-]+\/[a-f0-9]{16}$/,
          ),
        targetGroupArn: z
          .string()
          .regex(
            /^arn:aws:elasticloadbalancing:us-west-2:904534089871:targetgroup\/camel-bots-[a-zA-Z0-9-]+\/[a-f0-9]{16}$/,
          ),
        certificateArn: z
          .string()
          .regex(
            /^arn:aws:acm:us-west-2:904534089871:certificate\/[a-f0-9-]{36}$/,
          ),
      })
      .strict(),
    routes: z.array(Allowance).max(10),
    source: z
      .object({
        bucket: z.string().regex(/^camel-bots-prod-904534089871-[a-f0-9]{12}$/),
        prefix: z
          .string()
          .regex(/^camel-bots-production\/[a-f0-9-]{36}\/source-v1$/),
        region: z.literal("us-west-2"),
        socket: z.literal("/run/camel-bots-source/objects.sock"),
        maxBytes: z.literal(512 * 1024 * 1024),
        maxObjects: z.literal(10000),
        maxRequestsPerDay: z.literal(10000),
        maxExports: z.literal(200),
      })
      .strict(),
    inference: z
      .object({
        perRunCents: z.literal(25),
        accountRunsPerDay: z.literal(4),
        globalRunsPerDay: z.literal(8),
        totalCents: z.literal(1000),
        period: z.literal("monthly"),
      })
      .strict(),
    maxProjects: z.literal(20),
    maxProjectsPerAccount: z.literal(2),
    allowPublicRehearsal: z.literal(true),
    enrollment: z
      .object({
        slots: z.literal(10),
        oauthScopes: z.tuple([
          z.literal("identify"),
          z.literal("guilds"),
          z.literal("bot"),
        ]),
        botPermissions: z.literal("3072"),
        requireGuildManagement: z.literal(true),
      })
      .strict(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (
      a.host.exposure !== "dedicated-alb" ||
      a.host.authProvider !== "discord" ||
      a.host.discord?.clientId !== a.gatewayApplicationId
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Launch requires approved dedicated infrastructure and Discord identity",
      });
    if (
      a.host.budgetUSD !== 175 ||
      a.infrastructure.vpcId === "vpc-0df695a36bbb5a37f" ||
      a.host.subnetId === "subnet-0d3e5b6cf05ea96d7" ||
      a.infrastructure.natGatewayId === "nat-0e9b19d0711188caf" ||
      a.infrastructure.albSecurityGroupId === "sg-03c839ac5c02b76f8" ||
      new Set([...a.infrastructure.publicSubnetIds, a.host.subnetId]).size !==
        3 ||
      a.infrastructure.albSecurityGroupId === a.host.securityGroupId ||
      a.source.bucket !==
        `camel-bots-prod-904534089871-${a.host.previewId.replaceAll("-", "").slice(0, 12)}`
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Dedicated launch must use new exact network/ALB/bucket bindings and175USD reviewed allowance",
      });
    if (
      a.source.prefix !== `camel-bots-production/${a.host.previewId}/source-v1`
    )
      ctx.addIssue({
        code: "custom",
        message: "Source prefix must bind this approved launch",
      });
    const channels = a.routes.flatMap((t) =>
      t.channelIds.map((c) => t.guildId + ":" + c),
    );
    if (new Set(channels).size !== channels.length)
      ctx.addIssue({
        code: "custom",
        message: "Exclusive Discord channel assignment required",
      });
    const scopes = a.host.tenants
      .map((t) => JSON.stringify([t.owner, t.bot]))
      .sort();
    if (
      JSON.stringify(scopes) !==
        JSON.stringify(
          a.routes.map((t) => JSON.stringify([t.owner, t.bot])).sort(),
        ) ||
      a.routes.some(
        (t) =>
          !/^discord-[a-f0-9]{64}$/.test(t.owner) ||
          !allowanceWithinHost(t, a.host),
      )
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Exact Discord routing scopes must match approved tenant mounts and service policy",
      });
  });
export type LaunchApproval = z.infer<typeof LaunchApproval>;
export function currentLaunchApproval(raw: unknown, now = Date.now()) {
  const a = LaunchApproval.parse(raw);
  currentOngoingHost(a.host, now);
  if (a.routes.some((t) => allowanceExpired(t, now)))
    throw Error("Launch Discord allowance expired");
  return a;
}
export function readLaunchApproval(path: string) {
  const s = lstatSync(path);
  if (s.size > 16384 || !privateFilePermissions(path, s))
    throw Error("Private launch approval required");
  return currentLaunchApproval(JSON.parse(readFileSync(path, "utf8")));
}
export function sourceRolePolicy(a: LaunchApproval) {
  const resources = [
    "blobs",
    "packages",
    "releases",
    "operations",
    "preparations",
  ].map((k) => `arn:aws:s3:::${a.source.bucket}/${a.source.prefix}/${k}/*`);
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["s3:GetObject"],
        Resource: resources,
      },
      {
        Effect: "Allow",
        Action: ["s3:PutObject"],
        Resource: resources,
        Condition: {
          Null: { "s3:if-none-match": "false" },
          StringEquals: { "s3:x-amz-server-side-encryption": "AES256" },
        },
      },
      {
        Effect: "Deny",
        Action: ["s3:PutObject"],
        Resource: resources,
        Condition: { Null: { "s3:if-none-match": "true" } },
      },
    ],
  };
}
export function launchCredentials(service: "web" | "runner") {
  return service === "web"
    ? ["discord-oauth.secret", "camelrun.key"]
    : ["discord.token"];
}
export function assertLaunchWebConfig(a: LaunchApproval, env = process.env) {
  const expected = {
    PRODUCT_MODE: "launch",
    APP_AUDIENCE: "public",
    AUTH_MODE: "discord",
    PUBLIC_ORIGIN: a.host.publicOrigin,
    COOKIE_SECURE: "true",
    BUILDER_MODE: "camelrun",
    HOSTING_MODE: "gvisor",
    SOURCE_WORKSPACE_MODE: "camelrun",
    SOURCE_OBJECT_STORE: "proxy",
    SOURCE_OBJECT_SOCKET: a.source.socket,
    ALLOW_LOCAL_RUNNER: "true",
    DISCORD_OAUTH_CLIENT_ID: a.host.discord!.clientId,
    DISCORD_OAUTH_SYSTEMD_CREDENTIAL: "true",
    CAMELRUN_SYSTEMD_CREDENTIAL: "true",
    CAMELAI_BASE_URL: "https://run.camelai.com",
    SANDBOX_IMAGE: a.sandboxImage,
  };
  for (const [key, value] of Object.entries(expected))
    if (env[key] !== value)
      throw Error("Launch web configuration differs from approval");
  if (
    env.DISCORD_TOKEN ||
    env.AWS_ACCESS_KEY_ID ||
    env.AWS_SECRET_ACCESS_KEY ||
    env.AWS_SESSION_TOKEN ||
    env.SOURCE_S3_BUCKET ||
    env.SOURCE_S3_PREFIX
  )
    throw Error(
      "Launch web must use private source socket without AWS or Gateway credentials",
    );
}
