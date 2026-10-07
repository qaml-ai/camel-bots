import { z } from "zod";
import type { DatabaseSync } from "node:sqlite";

// Opt-in through trusted launch configuration; no request body selects a tier.
export const ProductQuotaPolicy = z
  .object({
    schemaVersion: z.literal(1),
    defaultTier: z.literal("standard"),
    internalTesterEnabled: z.boolean(),
  })
  .strict();
export type ProductQuotaPolicy = z.infer<typeof ProductQuotaPolicy>;
export type ProductTier = "legacy-pilot" | "standard" | "internal-tester";
export const PRODUCT_PROFILES = Object.freeze({
  "legacy-pilot": Object.freeze({
    buildsPerDay: 4,
    operationsPerDay: 20,
    projects: 2,
  }),
  standard: Object.freeze({
    buildsPerDay: 100,
    operationsPerDay: 1000,
    projects: 10,
  }),
  "internal-tester": Object.freeze({
    buildsPerDay: null,
    operationsPerDay: null,
    projects: null,
  }),
});
export const TesterAssignmentApproval = z
  .object({
    schemaVersion: z.literal(1),
    approved: z.literal(true),
    operationId: z.string().uuid(),
    expectedRevision: z.number().int().min(0).max(10000),
    owner: z.string().regex(/^discord-[a-f0-9]{64}$/),
    projectId: z.string().uuid(),
    action: z.enum(["assign", "revoke"]),
    tier: z.literal("internal-tester"),
    startsAt: z.iso.datetime(),
    expiresAt: z.iso.datetime(),
    approvalReference: z.string().trim().min(1).max(300),
  })
  .strict()
  .superRefine((a, c) => {
    const duration = Date.parse(a.expiresAt) - Date.parse(a.startsAt);
    if (duration <= 0 || duration > 30 * 86400000)
      c.addIssue({
        code: "custom",
        message: "Tester assignment must last at most 30 days",
      });
  });
export type TesterAssignmentApproval = z.infer<typeof TesterAssignmentApproval>;

export class ProductQuotas {
  readonly policy?: Readonly<ProductQuotaPolicy>;
  constructor(
    private db: DatabaseSync,
    policy?: ProductQuotaPolicy,
  ) {
    this.policy = policy
      ? Object.freeze(ProductQuotaPolicy.parse(policy))
      : undefined;
    db.exec(`CREATE TABLE IF NOT EXISTS quota_memberships(owner TEXT PRIMARY KEY,tier TEXT NOT NULL,starts INTEGER NOT NULL,expires INTEGER NOT NULL,operation TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_assignment_audit(operation TEXT PRIMARY KEY,owner TEXT NOT NULL,project TEXT NOT NULL,action TEXT NOT NULL,approval TEXT NOT NULL,at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS quota_daily_usage(owner TEXT NOT NULL,day TEXT NOT NULL,builds INTEGER NOT NULL DEFAULT 0,operations INTEGER NOT NULL DEFAULT 0,tester_builds INTEGER NOT NULL DEFAULT 0,tester_operations INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(owner,day));`);
  }
  effective(owner: string, now = Date.now()) {
    let tier: ProductTier = this.policy ? "standard" : "legacy-pilot";
    if (this.policy?.internalTesterEnabled) {
      const row = this.db
        .prepare(
          "SELECT tier,starts,expires FROM quota_memberships WHERE owner=? AND EXISTS(SELECT 1 FROM accounts WHERE owner=?)",
        )
        .get(owner, owner) as
        { tier: string; starts: number; expires: number } | undefined;
      if (
        row?.tier === "internal-tester" &&
        row.starts <= now &&
        row.expires > now
      )
        tier = "internal-tester";
    }
    return { tier, ...PRODUCT_PROFILES[tier] };
  }
  record(owner: string, kind: "builds" | "operations", now = Date.now()) {
    const tester = this.effective(owner, now).tier === "internal-tester";
    const day = new Date(now).toISOString().slice(0, 10);
    const column = kind === "builds" ? "builds" : "operations";
    const internal = kind === "builds" ? "tester_builds" : "tester_operations";
    this.db
      .prepare(
        `INSERT INTO quota_daily_usage(owner,day,${column},${internal}) VALUES(?,?,1,?) ON CONFLICT(owner,day) DO UPDATE SET ${column}=${column}+1,${internal}=${internal}+excluded.${internal}`,
      )
      .run(owner, day, Number(tester));
  }
  usage(owner: string, now = Date.now()) {
    return (
      this.db
        .prepare(
          "SELECT builds,operations,tester_builds AS testerBuilds,tester_operations AS testerOperations FROM quota_daily_usage WHERE owner=? AND day=?",
        )
        .get(owner, new Date(now).toISOString().slice(0, 10)) ?? {
        builds: 0,
        operations: 0,
        testerBuilds: 0,
        testerOperations: 0,
      }
    );
  }
}

// Trusted operator entrypoint only. Deliberately absent from app/MCP routes.
// Accounts are admitted by the verified OAuth callback. Assignment binds that
// exact account to its existing owned project, never a display name or role hint.
export function applyTesterAssignment(
  db: DatabaseSync,
  value: unknown,
  now = Date.now(),
) {
  const a = TesterAssignmentApproval.parse(value);
  if (Date.parse(a.startsAt) > now || Date.parse(a.expiresAt) <= now)
    throw Error("Tester assignment approval is not current");
  db.exec("BEGIN IMMEDIATE");
  try {
    if (
      !db.prepare("SELECT 1 FROM accounts WHERE owner=?").get(a.owner) ||
      !db
        .prepare("SELECT 1 FROM bots WHERE id=? AND owner=?")
        .get(a.projectId, a.owner)
    )
      throw Error(
        "Assignment requires an authenticated account and its owned project",
      );
    const existing = db
      .prepare("SELECT approval FROM quota_assignment_audit WHERE operation=?")
      .get(a.operationId) as { approval: string } | undefined;
    const encoded = JSON.stringify(a);
    if (existing) {
      if (existing.approval !== encoded)
        throw Error("Assignment operation reused with different approval");
      db.exec("COMMIT");
      return { applied: false, replay: true };
    }
    const revision = Number(
      (
        db
          .prepare(
            "SELECT count(*) n FROM quota_assignment_audit WHERE owner=?",
          )
          .get(a.owner) as { n: number }
      ).n,
    );
    if (revision !== a.expectedRevision)
      throw Error("Tester assignment changed; obtain fresh operator approval");
    if (
      Number(
        (
          db.prepare("SELECT count(*) n FROM quota_assignment_audit").get() as {
            n: number;
          }
        ).n,
      ) >= 10000
    )
      throw Error("Quota assignment audit capacity reached");
    if (a.action === "assign")
      db.prepare(
        "INSERT INTO quota_memberships VALUES(?,?,?,?,?) ON CONFLICT(owner) DO UPDATE SET tier=excluded.tier,starts=excluded.starts,expires=excluded.expires,operation=excluded.operation",
      ).run(
        a.owner,
        a.tier,
        Date.parse(a.startsAt),
        Date.parse(a.expiresAt),
        a.operationId,
      );
    else db.prepare("DELETE FROM quota_memberships WHERE owner=?").run(a.owner);
    db.prepare("INSERT INTO quota_assignment_audit VALUES(?,?,?,?,?,?)").run(
      a.operationId,
      a.owner,
      a.projectId,
      a.action,
      encoded,
      now,
    );
    db.exec("COMMIT");
    return { applied: true, replay: false, revision: revision + 1 };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}
