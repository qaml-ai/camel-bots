import { z } from "zod";
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
export const PreviewApproval = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    account: z.literal("904534089871"),
    region: z.literal("us-west-2"),
    previewId: z.string().uuid(),
    instanceId: z.string().regex(/^i-[a-f0-9]{17}$/),
    subnetId: z.string().regex(/^subnet-[a-f0-9]{17}$/),
    securityGroupId: z.string().regex(/^sg-[a-f0-9]{17}$/),
    instanceProfile: z.literal("camel-bots-preview-profile"),
    shutdownBehavior: z.literal("stop"),
    startsAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    budgetUSD: z.number().positive().max(175),
    publicOrigin: z.literal("https://bots.camelai.com"),
    audience: z.literal("public"),
    exposure: z.enum(["existing-alb", "cloudflare-tunnel", "dedicated-alb"]),
    gateway: z.literal("disabled"),
    paidInference: z.literal(false),
    sourcePublishing: z.literal(false),
    authProvider: z.enum(["oidc", "discord"]).default("oidc"),
    discord: z
      .object({ clientId: z.string().regex(/^\d{17,20}$/) })
      .strict()
      .optional(),
    oidc: z
      .object({
        issuer: z.url().startsWith("https://"),
        clientId: z.string().min(1).max(200),
        clientSecretRequired: z.boolean(),
      })
      .strict()
      .optional(),
    tenants: z
      .array(
        z
          .object({
            owner: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
            bot: z.string().uuid(),
          })
          .strict(),
      )
      .max(10),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (a.exposure !== "dedicated-alb" && a.budgetUSD > 75)
      ctx.addIssue({
        code: "custom",
        message: "Legacy shared pilot budget remains limited to75",
      });
    const start = Date.parse(a.startsAt),
      end = Date.parse(a.expiresAt);
    if (end <= start || end - start > 30 * 86400000)
      ctx.addIssue({
        code: "custom",
        message: "Pilot approval must expire within 30 days",
      });
    if (
      new Set(a.tenants.map((t) => tenantScope(t.owner, t.bot))).size !==
      a.tenants.length
    )
      ctx.addIssue({
        code: "custom",
        message: "Duplicate tenant storage scope",
      });
    if (
      (a.authProvider === "discord" && (!a.discord || a.oidc)) ||
      (a.authProvider === "oidc" && (!a.oidc || a.discord))
    )
      ctx.addIssue({
        code: "custom",
        message:
          "Exactly the selected identity provider configuration is required",
      });
    const issuer = a.oidc ? new URL(a.oidc.issuer) : undefined;
    if (
      issuer &&
      (issuer.username || issuer.password || issuer.search || issuer.hash)
    )
      ctx.addIssue({
        code: "custom",
        message: "Exact trusted issuer required",
      });
  });
export type PreviewApproval = z.infer<typeof PreviewApproval>;
export function currentApproval(raw: unknown, now = Date.now()) {
  const a = PreviewApproval.parse(raw);
  if (Date.parse(a.startsAt) > now || Date.parse(a.expiresAt) <= now)
    throw Error("Pilot approval is not current");
  return a;
}
export function readApproval(path: string) {
  const s = lstatSync(path);
  if (!s.isFile() || s.size > 16384 || (s.mode & 0o777) !== 0o600)
    throw Error("Private mode-600 approval required");
  return currentApproval(JSON.parse(readFileSync(path, "utf8")));
}
export function tenantScope(owner: string, bot: string) {
  return createHash("sha256")
    .update(JSON.stringify([owner, bot]))
    .digest("hex");
}
export function mountPlan(a: Pick<PreviewApproval, "tenants">) {
  return [
    {
      name: "web",
      target: "/var/lib/camel-bots-web",
      bytes: 256 * 1024 * 1024,
      inodes: 4096,
      user: "camel-web",
    },
    {
      name: "rehearsals",
      target: "/var/lib/camel-bots-runner/rehearsals",
      bytes: 8 * 1024 * 1024,
      inodes: 1024,
      user: "camel-runner",
    },
    ...a.tenants.map((t) => ({
      name: tenantScope(t.owner, t.bot),
      target:
        "/var/lib/camel-bots-runner/tenants/" + tenantScope(t.owner, t.bot),
      bytes: 8 * 1024 * 1024,
      inodes: 1024,
      user: "camel-runner",
    })),
  ].map((m) => ({
    ...m,
    image: "/var/lib/camel-bots-volumes/" + m.name + ".ext4",
  }));
}
export function expiryTimer(a: PreviewApproval) {
  const date = new Date(a.expiresAt)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d{3}Z$/, " UTC");
  return `[Unit]\nDescription=Approved public Camel Bots pilot expiry\n[Timer]\nOnCalendar=${date}\nPersistent=true\nUnit=camel-bots-pilot-expiry.service\n[Install]\nWantedBy=timers.target\n`;
}
export function minimumCredentials(
  a: Pick<PreviewApproval, "authProvider" | "oidc">,
) {
  return a.authProvider === "discord"
    ? ["discord-oauth.secret"]
    : a.oidc?.clientSecretRequired
      ? ["oidc.secret"]
      : [];
}
