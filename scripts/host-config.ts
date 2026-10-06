import { z } from "zod";
import { PreviewApproval, tenantScope } from "./preview-config.ts";

// Retain the stable storage/deployment identity; never emulate an ongoing
// service with a distant expiry date. Historical preview approvals stay strict.
export const OngoingHostApproval = z
  .object({
    ...PreviewApproval.shape,
    serviceMode: z.literal("ongoing"),
    instanceProfile: z.literal("camel-bots-production-profile"),
    expiresAt: z.null(),
    budgetUSD: z.literal(175),
    budgetPeriod: z.literal("monthly"),
    exposure: z.literal("dedicated-alb"),
    authProvider: z.literal("discord"),
    discord: z.object({ clientId: z.literal("1556800379226951682") }).strict(),
    oidc: z.never().optional(),
  })
  .strict()
  .superRefine((a, ctx) => {
    if (
      new Set(a.tenants.map((t) => tenantScope(t.owner, t.bot))).size !==
      a.tenants.length
    )
      ctx.addIssue({
        code: "custom",
        message: "Duplicate tenant storage scope",
      });
  });
export type OngoingHostApproval = z.infer<typeof OngoingHostApproval>;
export type HostApproval = PreviewApproval | OngoingHostApproval;
export function currentOngoingHost(raw: unknown, now = Date.now()) {
  const a = OngoingHostApproval.parse(raw);
  if (Date.parse(a.startsAt) > now)
    throw Error("Service approval has not started");
  return a;
}
export function allowanceExpired(
  a: { expiresAt: string | null },
  now = Date.now(),
) {
  return (
    a.expiresAt !== null &&
    (!Number.isFinite(Date.parse(a.expiresAt)) ||
      Date.parse(a.expiresAt) <= now)
  );
}
export function allowanceWithinHost(
  a: { expiresAt: string | null },
  host: HostApproval,
) {
  if (host.expiresAt === null) return true;
  return (
    a.expiresAt !== null &&
    Date.parse(a.expiresAt) <= Date.parse(host.expiresAt)
  );
}
