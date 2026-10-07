import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { Store } from "../server/store.ts";
import { discordOwner } from "../server/auth-discord.ts";
import {
  ProductQuotaPolicy,
  TesterAssignmentApproval,
  applyTesterAssignment,
} from "../server/product-quotas.ts";
import { LaunchApproval } from "../scripts/launch-config.ts";
import { createApp } from "../server/app.ts";
import {
  actionInputs,
  createInput,
  toolCatalog,
} from "../server/builder-actions.ts";
import { approval } from "./helpers/launch.ts";

const policy = {
  schemaVersion: 1,
  defaultTier: "standard",
  internalTesterEnabled: true,
} as const;
const owner = discordOwner("1550000000000000001"),
  other = discordOwner("1550000000000000002");
function fixture(enabled = true) {
  const root = mkdtempSync(join(tmpdir(), "product-quotas-"));
  const path = join(root, "control.sqlite");
  const p = enabled ? policy : undefined;
  const a = LaunchApproval.parse({
    ...approval(),
    ...(p ? { productQuotas: p } : {}),
  });
  const store = new Store(path, p);
  store.admitAccount(owner);
  store.admitAccount(other);
  const bot = store.create(owner, "Tester owned project", a);
  const foreign = store.create(other, "Other owned project", a);
  const now = Date.now();
  const assignment = (
    revision = 0,
    action: "assign" | "revoke" = "assign",
  ) => ({
    schemaVersion: 1,
    approved: true,
    operationId: randomUUID(),
    expectedRevision: revision,
    owner,
    projectId: bot.id,
    action,
    tier: "internal-tester",
    startsAt: new Date(now - 1000).toISOString(),
    expiresAt: new Date(now + 86400000).toISOString(),
    approvalReference:
      "Synthetic operator-only approval; no production assignment",
  });
  const close = () => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, path, a, store, bot, foreign, now, assignment, close };
}

test("standard product quotas do not inherit pilot shared operation/build caps and remain opt-in", () => {
  const f = fixture();
  try {
    assert.deepEqual(f.store.quotas.effective(owner), {
      tier: "standard",
      buildsPerDay: 100,
      operationsPerDay: 1000,
      projects: 10,
    });
    for (let i = 0; i < 9; i++)
      f.store.reserveModelBuild(f.a, owner, f.bot.id, "run-" + i);
    assert.equal(
      (f.store.accountQuota(owner, f.a).usageToday as any).builds,
      9,
    );
    for (let i = 0; i < 110; i++) f.store.reservePublicOperation(other);
    f.store.db
      .prepare("INSERT INTO public_usage VALUES(?,?,999)")
      .run(owner, new Date().toISOString().slice(0, 10));
    f.store.reservePublicOperation(owner);
    assert.throws(
      () => f.store.reservePublicOperation(owner),
      /public operation allowance/,
    );
    for (let i = 1; i < 10; i++) f.store.create(owner, "Draft " + i, f.a);
    assert.throws(
      () => f.store.create(owner, "Too many drafts", f.a),
      /Maximum 10/,
    );
    assert.equal(
      ProductQuotaPolicy.safeParse({ ...policy, isAdmin: true }).success,
      false,
    );
  } finally {
    f.close();
  }
  const legacy = fixture(false);
  try {
    for (let i = 0; i < 4; i++)
      legacy.store.reserveModelBuild(
        legacy.a,
        owner,
        legacy.bot.id,
        "old-" + i,
      );
    assert.throws(
      () =>
        legacy.store.reserveModelBuild(
          legacy.a,
          owner,
          legacy.bot.id,
          "old-beyond",
        ),
      /Approved model build allowance/,
    );
    applyTesterAssignment(legacy.store.db, legacy.assignment());
    assert.equal(legacy.store.quotas.effective(owner).tier, "legacy-pilot");
  } finally {
    legacy.close();
  }
});

test("operator tester assignment is account/project bound, durable, audited, expires and revokes without client promotion", () => {
  const f = fixture();
  let reopened: Store | undefined;
  try {
    const a = f.assignment();
    assert.throws(
      () =>
        applyTesterAssignment(f.store.db, { ...a, projectId: f.foreign.id }),
      /authenticated account/,
    );
    assert.throws(
      () =>
        applyTesterAssignment(f.store.db, {
          ...a,
          owner: discordOwner("1550000000000000099"),
        }),
      /authenticated account/,
    );
    assert.throws(() =>
      applyTesterAssignment(f.store.db, { ...a, approved: false }),
    );
    assert.throws(
      () =>
        applyTesterAssignment(f.store.db, {
          ...a,
          expiresAt: new Date(f.now + 31 * 86400000).toISOString(),
        }),
      /at most 30 days/,
    );
    assert.equal(applyTesterAssignment(f.store.db, a).applied, true);
    assert.equal(f.store.quotas.effective(owner).tier, "internal-tester");
    assert.equal(f.store.quotas.effective(other).tier, "standard");
    f.store.db
      .prepare("INSERT INTO public_usage VALUES(?,?,1000)")
      .run(owner, new Date().toISOString().slice(0, 10));
    for (let i = 0; i < 25; i++) f.store.reservePublicOperation(owner);
    for (let i = 0; i < 12; i++)
      f.store.create(owner, "Internal draft " + i, f.a);
    assert.equal((f.store.quotas.usage(owner) as any).testerOperations, 25);
    assert.equal(
      f.store.quotas.effective(owner, f.now + 86400001).tier,
      "standard",
    );
    reopened = new Store(f.path, policy);
    assert.equal(reopened.quotas.effective(owner).tier, "internal-tester");
    const disabledWhileAssigned = new Store(f.path, {
      ...policy,
      internalTesterEnabled: false,
    });
    try {
      assert.equal(
        disabledWhileAssigned.quotas.effective(owner).tier,
        "standard",
      );
    } finally {
      disabledWhileAssigned.close();
    }
    assert.throws(
      () =>
        applyTesterAssignment(reopened!.db, {
          ...a,
          approvalReference: "changed",
        }),
      /different approval/,
    );
    assert.equal(applyTesterAssignment(reopened.db, a).replay, true);
    assert.equal(
      applyTesterAssignment(reopened.db, f.assignment(1, "revoke")).applied,
      true,
    );
    assert.equal(f.store.quotas.effective(owner).tier, "standard");
    assert.throws(
      () => f.store.reservePublicOperation(owner),
      /public operation allowance/,
    );
    assert.throws(
      () => applyTesterAssignment(f.store.db, f.assignment(0)),
      /fresh operator approval/,
    );
    assert.equal(applyTesterAssignment(f.store.db, a).replay, true);
    assert.equal(f.store.quotas.effective(owner).tier, "standard");
    const disabled = new Store(f.path, {
      ...policy,
      internalTesterEnabled: false,
    });
    try {
      assert.equal(disabled.quotas.effective(owner).tier, "standard");
    } finally {
      disabled.close();
    }
    assert.equal(
      (
        f.store.db
          .prepare("SELECT count(*) n FROM quota_assignment_audit")
          .get() as any
      ).n,
      2,
    );
    assert.equal(
      actionInputs.chat.safeParse({ text: "build", isAdmin: true }).success,
      false,
    );
    assert.equal(
      createInput.safeParse({ name: "draft", tier: "internal-tester" }).success,
      false,
    );
    assert(!JSON.stringify(toolCatalog()).includes("assign-product-tier"));
    assert.throws(
      () => f.store.get(f.foreign.id, owner),
      /not found|access|owner/i,
    );
  } finally {
    reopened?.close();
    f.close();
  }
});

test("tester bypass never grants unlimited paid spend; UTC monthly reservations and unknown/replayed outcomes stay fenced", () => {
  const f = fixture();
  try {
    applyTesterAssignment(f.store.db, f.assignment());
    for (let i = 0; i < 40; i++)
      f.store.reserveModelBuild(f.a, owner, f.bot.id, "internal-" + i);
    assert.equal((f.store.quotas.usage(owner) as any).testerBuilds, 40);
    assert.throws(
      () => f.store.reserveModelBuild(f.a, owner, f.bot.id, "next"),
      /Monthly model spending/,
    );
    assert.throws(
      () => f.store.reserveModelBuild(f.a, owner, f.bot.id, "internal-0"),
      /already reserved/,
    );
    const info = f.store.accountQuota(owner, f.a) as any;
    assert.equal(info.spending.sharedMonthlyLimitCents, 1000);
    assert.equal(info.spending.sharedMonthlyGuardChargeCents, 1000);
    assert.equal(info.spending.accountMonth.providerReportedUSD, null);
    assert.equal(info.spending.actualInvoiceVerified, false);
    const tomorrow = f.now + 86400000;
    assert.throws(
      () =>
        f.store.reserveModelBuild(f.a, owner, f.bot.id, "tomorrow", tomorrow),
      /Monthly model spending/,
    );
    const nextMonth = Date.UTC(
      new Date(f.now).getUTCFullYear(),
      new Date(f.now).getUTCMonth() + 1,
      1,
    );
    f.store.reserveModelBuild(f.a, owner, f.bot.id, "new-month", nextMonth);
  } finally {
    f.close();
  }
});

test("provider usage is separate from reserved maxima, never auto-refunds and overrun only increases spending guard", () => {
  const f = fixture();
  try {
    f.store.reserveModelBuild(f.a, owner, f.bot.id, "small");
    f.store.recordModelUsage(f.bot, "small", {
      id: "run-small",
      status: "completed",
      usage: { costUsd: 0.04, subagentCostUsd: 0.01 },
    });
    let info = f.store.accountQuota(owner, f.a) as any;
    assert.equal(info.spending.accountMonth.reservedCents, 25);
    assert.equal(info.spending.accountMonth.providerReportedUSD, 0.05);
    assert.equal(info.spending.sharedMonthlyGuardChargeCents, 25);
    f.store.recordModelUsage(f.bot, "small", {
      id: "run-small",
      status: "completed",
      usage: null,
    });
    assert.equal(
      (f.store.accountQuota(owner, f.a) as any).spending.accountMonth
        .providerReportedUSD,
      0.05,
    );
    assert.throws(
      () =>
        f.store.recordModelUsage(f.bot, "small", {
          id: "other-run",
          usage: { costUsd: 0 },
        }),
      /different run/,
    );
    f.store.reserveModelBuild(f.a, owner, f.bot.id, "overrun");
    f.store.recordModelUsage(f.bot, "overrun", {
      id: "run-overrun",
      status: "failed",
      usage: { costUsd: 10 },
    });
    f.store.recordModelUsage(f.bot, "overrun", {
      id: "run-overrun",
      status: "failed",
      usage: { costUsd: 0 },
    });
    info = f.store.accountQuota(owner, f.a) as any;
    assert.equal(info.spending.sharedMonthlyGuardChargeCents, 1025);
    assert.throws(
      () =>
        f.store.reserveModelBuild(
          f.a,
          other,
          f.foreign.id,
          "blocked-by-shared-spend",
        ),
      /Monthly model spending/,
    );
    const foreignInfo = f.store.accountQuota(other, f.a) as any;
    assert.equal(foreignInfo.spending.accountMonth.reservations, 0);
    assert.equal(foreignInfo.spending.accountMonth.providerReportedUSD, null);
    assert.equal(foreignInfo.spending.sharedMonthlyGuardChargeCents, 1025);
    assert.equal(
      (
        f.store.db
          .prepare("SELECT count(*) n FROM model_reservation_refunds")
          .get() as any
      ).n,
      0,
    );
  } finally {
    f.close();
  }
});

test("quota introspection requires the app session, does not trust owner/tier hints, and exposes no operator assignment route", async () => {
  const root = mkdtempSync(join(tmpdir(), "quota-http-"));
  const instance = await createApp({
    dataPath: join(root, "control.sqlite"),
    fixture: true,
  });
  const origin = "http://127.0.0.1:4310";
  try {
    assert.equal(
      (await instance.app.inject({ method: "GET", url: "/api/quota" }))
        .statusCode,
      401,
    );
    const login = await instance.app.inject({
      method: "POST",
      url: "/api/login",
      headers: { origin },
      payload: {},
    });
    const cookie = login.headers["set-cookie"]!.toString().split(";")[0];
    const response = await instance.app.inject({
      method: "GET",
      url: "/api/quota?owner=" + other + "&tier=internal-tester",
      headers: { cookie },
    });
    assert.equal(response.statusCode, 200, response.body);
    assert.equal(response.json().product.tier, "legacy-pilot");
    assert(!response.body.includes("discord-"));
    assert.equal(
      (
        await instance.app.inject({
          method: "POST",
          url: "/api/quota",
          headers: { origin, cookie, "x-csrf-token": login.json().csrf },
          payload: { tier: "internal-tester" },
        })
      ).statusCode,
      404,
    );
    const cli = spawnSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "scripts/assign-product-tier.ts",
        "apply",
        "/tmp/untrusted.json",
      ],
      { encoding: "utf8" },
    );
    assert.notEqual(cli.status, 0);
    assert.match(cli.stderr, /operator command|separate private/);
  } finally {
    await instance.app.close();
    rmSync(root, { recursive: true, force: true });
  }
});
