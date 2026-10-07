import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  mkdtempSync,
  chmodSync,
  mkdirSync,
  rmSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  symlinkSync,
  realpathSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import {
  PreviewApproval,
  currentApproval,
  mountPlan,
  expiryTimer,
  minimumCredentials,
  tenantScope,
} from "../scripts/preview-config.ts";
import { mountUnit } from "../scripts/preview-mounts.ts";
import { verifyHost } from "../scripts/verify-preview-host.ts";
import { createBackup, restoreBackup } from "../scripts/preview-backup.ts";
import { serviceCredential } from "../server/service-credentials.ts";
import { validateServiceConfig } from "../scripts/preview-service-config.ts";
import {
  verifyPreviewAws,
  handoffOidcSecret,
  parameterName,
} from "../scripts/preview-handoff.ts";
import { Store } from "../server/store.ts";
import { Broker } from "../runner/broker.ts";
import { starter } from "../server/domain.ts";
import { compileFiles } from "../server/engine.ts";
import { execute } from "../server/sandbox.ts";
const owner = "backup-owner",
  bot = randomUUID();
function approval() {
  return currentApproval({
    schemaVersion: 1,
    approved: true,
    account: "904534089871",
    region: "us-west-2",
    previewId: randomUUID(),
    instanceId: "i-00000000000000000",
    subnetId: "subnet-0d3e5b6cf05ea96d7",
    securityGroupId: "sg-0422b5eaf1185c19a",
    instanceProfile: "camel-bots-preview-profile",
    shutdownBehavior: "stop",
    startsAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 29 * 86400000).toISOString(),
    budgetUSD: 75,
    publicOrigin: "https://bots.camelai.com",
    audience: "public",
    exposure: "cloudflare-tunnel",
    gateway: "disabled",
    paidInference: false,
    sourcePublishing: false,
    oidc: {
      issuer: "https://identity.invalid",
      clientId: "synthetic",
      clientSecretRequired: false,
    },
    tenants: [{ owner, bot }],
  });
}
test("persistent approval binds subnet/profile/host, expiry, public audience and minimum secret set without weakening disposable approval", () => {
  const a = approval(),
    host = {
      account: a.account,
      region: a.region,
      instanceId: a.instanceId,
      subnetId: a.subnetId,
      groups: [a.securityGroupId],
      profileArn: `arn:aws:iam::${a.account}:instance-profile/${a.instanceProfile}`,
    };
  verifyHost(a, host);
  assert.throws(
    () => verifyHost(a, { ...host, subnetId: "subnet-0d2ba022cbf0799a7" }),
    /binding/,
  );
  assert.throws(
    () =>
      verifyHost(a, {
        ...host,
        profileArn: `arn:aws:iam::${a.account}:instance-profile/deepseek-rtx4-router-profile`,
      }),
    /binding/,
  );
  assert.throws(
    () =>
      verifyHost(a, {
        ...host,
        groups: [...host.groups, "sg-00000000000000000"],
      }),
    /binding/,
  );
  for (const changed of [
    { approved: false },
    { paidInference: true },
    { gateway: "discord" },
    { sourcePublishing: true },
    { budgetUSD: 100 },
    { audience: "owner" },
    { expiresAt: new Date(Date.now() + 31 * 86400000).toISOString() },
    { tenants: [...a.tenants, ...a.tenants] },
  ])
    assert.equal(
      PreviewApproval.safeParse({ ...a, ...changed }).success,
      false,
    );
  assert.throws(
    () => currentApproval(a, Date.parse(a.expiresAt) + 1),
    /current/,
  );
  assert.match(expiryTimer(a), /Persistent=true/);
  assert.doesNotMatch(expiryTimer(a), /shutdown|terminate/);
  assert.deepEqual(minimumCredentials(a), []);
  assert.deepEqual(
    minimumCredentials({
      ...a,
      oidc: { ...a.oidc!, clientSecretRequired: true },
    }),
    ["oidc.secret"],
  );
  const discord = PreviewApproval.parse({
    ...a,
    authProvider: "discord",
    oidc: undefined,
    discord: { clientId: "1556800379226951682" },
  });
  assert.deepEqual(minimumCredentials(discord), ["discord-oauth.secret"]);
  assert.equal(
    parameterName(discord),
    `/camel-bots-pilot/${a.previewId}/discord-oauth.secret`,
  );
  assert.equal(
    PreviewApproval.safeParse({
      ...a,
      authProvider: "discord",
      discord: { clientId: "1556800379226951682" },
    }).success,
    false,
  );
  const mounts = mountPlan(a),
    native = mounts.find((m) => m.name === tenantScope(owner, bot))!;
  assert.equal(native.bytes, 8 * 1024 * 1024);
  assert.equal(native.inodes, 1024);
  assert.match(mountUnit(native), /loop,nodev,nosuid,noexec/);
  assert.equal(
    native.target,
    "/var/lib/camel-bots-runner/tenants/" + tenantScope(owner, bot),
  );
  assert.notEqual(tenantScope(owner, bot), tenantScope("other", bot));
});
test("service credentials accept only private named regular files and reject symlinks, permissive modes and multiline values", () => {
  const dir = mkdtempSync(join(tmpdir(), "oidc-credential-"));
  try {
    const path = join(dir, "oidc.secret");
    writeFileSync(path, "synthetic-client-secret", { mode: 0o600 });
    assert.equal(
      serviceCredential("oidc.secret", dir),
      "synthetic-client-secret",
    );
    rmSync(path);
    writeFileSync(path, "x", { mode: 0o644 });
    chmodSync(path, 0o644); // Fixture must stay permissive even under umask 077.
    assert.throws(() => serviceCredential("oidc.secret", dir), /private/);
    rmSync(path);
    writeFileSync(path, "x\ny", { mode: 0o600 });
    assert.throws(() => serviceCredential("oidc.secret", dir), /private/);
    rmSync(path);
    symlinkSync("/dev/null", path);
    assert.throws(() => serviceCredential("oidc.secret", dir), /private/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("public service configuration rejects ambient secrets, source publishing, wrong auth/exposure and unapproved bot allowances", () => {
  const a = approval(),
    image = "sha256:" + "a".repeat(64);
  const web = {
    NODE_ENV: "production",
    APP_AUDIENCE: "public",
    AUTH_MODE: "oidc",
    COOKIE_SECURE: "true",
    PUBLIC_ORIGIN: a.publicOrigin,
    OIDC_ISSUER: a.oidc!.issuer,
    OIDC_CLIENT_ID: a.oidc!.clientId,
    OIDC_SYSTEMD_CREDENTIAL: "false",
    BUILDER_MODE: "fixture",
    HOSTING_MODE: "gvisor",
    CONTROL_DB_PATH: "/var/lib/camel-bots-web/control.sqlite",
    RUNNER_SOCKET: "/run/camel-bots/runner.sock",
    MAINTENANCE_DIRECTORY: "/var/lib/camel-bots-maintenance",
    BIND_HOST: "127.0.0.1",
    ALLOW_LOCAL_RUNNER: "true",
    SANDBOX_IMAGE: image,
    SOURCE_WORKSPACE_MODE: "disabled",
  };
  const runner = {
    RUNNER_APPROVED: "true",
    GATEWAY_MODE: "disabled",
    RUNNER_DATA: "/var/lib/camel-bots-runner",
    RUNNER_SOCKET: web.RUNNER_SOCKET,
    RUNNER_ALLOWANCES:
      "/run/credentials/camel-bots-runner.service/allowances.json",
    SANDBOX_IMAGE: image,
  };
  const text = (values: Record<string, string | undefined>) =>
    Object.entries(values)
      .filter(([, v]) => v !== undefined)
      .map(([k, v]) => k + "=" + v)
      .join("\n");
  const allowances = [
    {
      owner,
      bot,
      guildId: "1556799757756661770",
      channelIds: ["1556799758314635327"],
      expiresAt: a.expiresAt,
    },
  ];
  validateServiceConfig(a, text(web), text(runner), allowances);
  const discord = PreviewApproval.parse({
    ...a,
    authProvider: "discord",
    oidc: undefined,
    discord: { clientId: "1556800379226951682" },
  });
  const {
    OIDC_ISSUER,
    OIDC_CLIENT_ID,
    OIDC_SYSTEMD_CREDENTIAL,
    ...publicSettings
  } = web;
  const discordWeb = {
    ...publicSettings,
    AUTH_MODE: "discord",
    DISCORD_OAUTH_CLIENT_ID: discord.discord!.clientId,
    DISCORD_OAUTH_SYSTEMD_CREDENTIAL: "true",
  };
  validateServiceConfig(discord, text(discordWeb), text(runner), allowances);
  assert.throws(
    () =>
      validateServiceConfig(
        discord,
        text({ ...discordWeb, OIDC_ISSUER }),
        text(runner),
        allowances,
      ),
    /OIDC/,
  );
  assert.throws(
    () =>
      validateServiceConfig(
        discord,
        text({
          ...discordWeb,
          DISCORD_OAUTH_CLIENT_SECRET: "synthetic-secret",
        }),
        text(runner),
        allowances,
      ),
    /configuration only/,
  );
  for (const change of [
    { AUTH_MODE: "password" },
    { BIND_HOST: "0.0.0.0" },
    { BIND_HOST: "::ffff:0.0.0.0" },
    { DISCORD_TOKEN: "synthetic" },
    { OIDC_CLIENT_SECRET: "synthetic" },
    { BUILDER_MODE: "camelrun" },
    { SOURCE_WORKSPACE_MODE: "camelrun" },
    { SOURCE_S3_BUCKET: "foreign" },
    { SANDBOX_IMAGE: "mutable:latest" },
  ])
    assert.throws(() =>
      validateServiceConfig(
        a,
        text({ ...web, ...change }),
        text(runner),
        allowances,
      ),
    );
  assert.throws(() =>
    validateServiceConfig(
      a,
      text(web),
      text({ ...runner, GATEWAY_MODE: "discord" }),
      allowances,
    ),
  );
  assert.throws(() =>
    validateServiceConfig(a, text(web), text(runner), [
      { ...allowances[0], owner: "foreign" },
    ]),
  );
  assert.throws(() =>
    validateServiceConfig(a, text(web), text(runner), [
      {
        ...allowances[0],
        expiresAt: new Date(Date.parse(a.expiresAt) + 1).toISOString(),
      },
    ]),
  );
  const role = JSON.parse(
    readFileSync(
      new URL("../deploy/pilot-ssm-role-policy.json", import.meta.url),
      "utf8",
    ),
  );
  assert(
    !role.Statement.some((s: any) =>
      s.Action.some((action: string) =>
        /GetParameter|GetSecret|s3:|ec2:Describe/.test(action),
      ),
    ),
  );
  for (const unit of ["web", "runner"]) {
    const text = readFileSync(
      new URL(`../deploy/camel-bots-${unit}.service`, import.meta.url),
      "utf8",
    );
    assert.match(text, /IPAddressDeny=169\.254\.169\.254\/32/);
    assert.match(text, /IPAddressDeny=fd00:ec2::254\/128/);
    assert.match(text, /MemoryMax=512M/);
    assert.match(text, /ProtectProc=invisible/);
  }
});
test("minimum secret staging checks exact AWS host and retained encrypted disk first; no bundled Discord/model/password upload", () => {
  const dir = mkdtempSync(join(tmpdir(), "pilot-handoff-")),
    a = approval();
  const path = join(dir, "selected.secret");
  writeFileSync(path, "synthetic-oidc-client-secret", { mode: 0o600 });
  const host = {
    InstanceId: a.instanceId,
    State: { Name: "running" },
    SubnetId: a.subnetId,
    InstanceType: "c6a.large",
    SecurityGroups: [{ GroupId: a.securityGroupId }],
    IamInstanceProfile: {
      Arn: `arn:aws:iam::${a.account}:instance-profile/${a.instanceProfile}`,
    },
    MetadataOptions: { HttpTokens: "required", HttpPutResponseHopLimit: 1 },
    BlockDeviceMappings: [
      {
        Ebs: { VolumeId: "vol-00000000000000000", DeleteOnTermination: false },
      },
    ],
    Tags: [
      { Key: "CamelBotsPreview", Value: a.previewId },
      { Key: "ExpiresAt", Value: a.expiresAt },
    ],
  };
  const calls: { args: string[]; input?: string }[] = [];
  const invoke = (args: string[], input?: string) => {
    calls.push({ args, input });
    if (args[0] === "sts") return JSON.stringify({ Account: a.account });
    if (args[1] === "describe-instances")
      return JSON.stringify({ Reservations: [{ Instances: [host] }] });
    if (args[1] === "describe-instance-attribute")
      return JSON.stringify({
        InstanceId: a.instanceId,
        InstanceInitiatedShutdownBehavior: { Value: "stop" },
      });
    if (args[1] === "describe-volumes")
      return JSON.stringify({
        Volumes: [
          {
            Encrypted: true,
            Size: 16,
            VolumeType: "gp3",
            Attachments: [{ InstanceId: a.instanceId }],
          },
        ],
      });
    assert.equal(args[1], "put-parameter");
    return "{}";
  };
  try {
    verifyPreviewAws(a, invoke);
    assert.deepEqual(handoffOidcSecret(a, undefined, invoke), { staged: 0 });
    assert.throws(() => handoffOidcSecret(a, path, invoke), /refused/);
    const selected = { ...a, oidc: { ...a.oidc!, clientSecretRequired: true } };
    assert.equal(handoffOidcSecret(selected, path, invoke).staged, 1);
    const uploads = calls.filter((c) => c.args[1] === "put-parameter");
    assert.equal(uploads.length, 1);
    const request = JSON.parse(uploads[0].input!);
    assert.equal(request.Name, parameterName(a));
    assert.equal(request.Value, "synthetic-oidc-client-secret");
    assert.equal(request.Overwrite, false);
    assert(
      calls.every(
        (c) => !c.args.join(" ").includes("synthetic-oidc-client-secret"),
      ),
    );
    host.BlockDeviceMappings[0].Ebs.DeleteOnTermination = true;
    assert.throws(() => handoffOidcSecret(selected, path, invoke), /refused/);
    assert.equal(calls.filter((c) => c.args[1] === "put-parameter").length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
function fixture(root: string) {
  const web = join(root, "web"),
    runner = join(root, "runner"),
    maintenance = join(root, "maintenance");
  for (const path of [web, runner, maintenance])
    mkdirSync(path, { mode: 0o700 });
  mkdirSync(join(maintenance, ".maintenance"), { mode: 0o700 });
  const control = new Store(join(web, "control.sqlite"));
  control.create(owner, "Synthetic backup");
  control.close();
  const registry = new DatabaseSync(join(runner, "registry.sqlite"));
  registry.exec(
    "CREATE TABLE releases(id TEXT);INSERT INTO releases VALUES('synthetic')",
  );
  registry.close();
  return { web, runner, maintenance };
}
test("consistent private backups reject live owners and symlinks; restore verifies hashes, scopes, preserves source and cannot overwrite", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "backup-"))),
    a = approval(),
    roots = fixture(root),
    archive = join(root, "archive");
  try {
    mkdirSync(join(roots.runner, ".owner"));
    assert.throws(() => createBackup(a, roots, archive, () => {}), /owner/);
    rmSync(join(roots.runner, ".owner"), { recursive: true });
    assert.throws(
      () =>
        createBackup(a, roots, archive, () => {
          throw Error("still active");
        }),
      /active/,
    );
    const db = join(roots.web, "control.sqlite"),
      before = readFileSync(db);
    assert.equal(createBackup(a, roots, archive, () => {}).files, 2);
    assert.deepEqual(readFileSync(db), before);
    assert.throws(() => createBackup(a, roots, archive, () => {}), /new/);
    const copy = join(root, "restored");
    restoreBackup(a, archive, copy);
    assert.deepEqual(readFileSync(join(copy, "web/control.sqlite")), before);
    assert.throws(() => new Store(join(copy, "web/control.sqlite")), /fenced/);
    assert.throws(
      () =>
        new Broker(
          join(copy, "runner"),
          {
            kind: "test-only",
            image: "synthetic",
            execute: async () => ({ actions: [] }),
          },
          [],
        ),
      /fenced/,
    );
    assert.throws(() => restoreBackup(a, archive, copy), /new/);
    assert.throws(
      () =>
        restoreBackup(
          { ...a, previewId: randomUUID() },
          archive,
          join(root, "foreign"),
        ),
      /binding/,
    );
    const manifest = JSON.parse(
      readFileSync(join(archive, "manifest.json"), "utf8"),
    );
    manifest.files[0].path = "../outside";
    writeFileSync(join(archive, "manifest.json"), JSON.stringify(manifest));
    assert.throws(
      () => restoreBackup(a, archive, join(root, "traversal")),
      /path/,
    );
    rmSync(archive, { recursive: true });
    createBackup(a, roots, archive, () => {});
    writeFileSync(join(archive, "web/control.sqlite"), "tampered");
    assert.throws(
      () => restoreBackup(a, archive, join(root, "tampered")),
      /hash/,
    );
    rmSync(archive, { recursive: true });
    rmSync(db);
    symlinkSync(join(roots.runner, "registry.sqlite"), db);
    assert.throws(() => createBackup(a, roots, archive, () => {}), /source/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test("native workerd backup restores the stable DO object and counter on an isolated copy; original and metadata SQLite are preserved", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "native-backup-"))),
    a = approval(),
    roots = fixture(root),
    namespace = tenantScope(owner, bot),
    native = join(roots.runner, "tenants", namespace),
    archive = join(root, "archive");
  mkdirSync(native, { recursive: true, mode: 0o700 });
  const artifact = await compileFiles(starter()),
    event = {
      version: 1 as const,
      kind: "discord.message" as const,
      guildId: "1556799757756661770",
      channelId: "general",
      id: "backup-before",
      author: "Synthetic",
      text: "hi",
      mentioned: true,
    };
  try {
    assert.match(
      (await execute(artifact, event, native, namespace)).actions[0].text,
      /#1/,
    );
    const hashes = () =>
      readdirSync(native, { recursive: true })
        .map(String)
        .filter((p) => p.endsWith(".sqlite"))
        .map((p) => [p, readFileSync(join(native, p)).toString("base64")]);
    const before = hashes();
    assert(before.length >= 2, "workerd metadata and object databases exist");
    createBackup(a, roots, archive, () => {});
    const copy = join(root, "restored");
    restoreBackup(a, archive, copy);
    const restored = join(copy, "runner/tenants", namespace);
    // Explicit test-only execution of the isolated copy, not production startup.
    assert.match(
      (
        await execute(
          artifact,
          { ...event, id: "backup-after" },
          restored,
          namespace,
        )
      ).actions[0].text,
      /#2/,
    );
    assert.deepEqual(hashes(), before);
    assert.match(
      (
        await execute(
          artifact,
          { ...event, id: "original-after" },
          native,
          namespace,
        )
      ).actions[0].text,
      /#2/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
