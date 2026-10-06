import { test } from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
  chmodSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUID } from "node:crypto";
import { parseEnv } from "node:util";
import {
  runAwsHandoff,
  prefix,
  privateFile,
  type Cli,
} from "../scripts/secure-aws-handoff.ts";
import { receiveAwsSecrets } from "../scripts/receive-aws-secrets.ts";
test("AWS handoff binds account/private instance/expiry and transfers synthetic secrets only through stdin", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aws-handoff-"));
  const files = {
    server: join(dir, "server.env"),
    discord: join(dir, "discord.env"),
  };
  const a = {
    approved: true as const,
    account: "904534089871" as const,
    region: "us-west-2" as const,
    instanceId: "i-00000000000000001",
    previewId: randomUUID(),
    subnetId: "subnet-0d2ba022cbf0799a7" as const,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const values = {
    camel: "synthetic-camel-key",
    discord: "synthetic-discord-token",
    password: "synthetic-owner-password",
  };
  writeFileSync(
    files.server,
    `CAMELAI_API_KEY=${values.camel}\nAUTH_PASSWORD=${values.password}\n`,
    { mode: 0o600 },
  );
  writeFileSync(
    files.discord,
    `DISCORD_TOKEN=${values.discord}\nDISCORD_GUILD_ID=1556799757756661770\n`,
    { mode: 0o600 },
  );
  const calls: { args: string[]; input?: string }[] = [];
  const fake: Cli = (args, input) => {
    calls.push({ args, input });
    if (args[0] === "sts") return JSON.stringify({ Account: a.account });
    if (args[0] === "ec2")
      return JSON.stringify({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: a.instanceId,
                State: { Name: "running" },
                SubnetId: a.subnetId,
                Tags: [{ Key: "CamelBotsPreview", Value: a.previewId }],
              },
            ],
          },
        ],
      });
    if (args[1] === "put-parameter") {
      const p = JSON.parse(input!);
      assert.equal(p.Type, "SecureString");
      assert.equal(p.Overwrite, false);
      assert.ok(p.Name.startsWith(prefix(a)));
      return "{}";
    }
    if (args[1] === "send-command")
      return JSON.stringify({ Command: { CommandId: randomUUID() } });
    if (args[1] === "get-command-invocation")
      return JSON.stringify({
        Status: "Success",
        StandardOutputContent: JSON.stringify({
          camelRunKeyEntered: true,
          discordTokenEntered: true,
          ownerPasswordEntered: true,
          privateFiles: true,
        }),
      });
    if (args[1] === "delete-parameter") return "{}";
    throw Error("Unexpected fake operation");
  };
  try {
    const result = await runAwsHandoff(a, files, fake, async () => {});
    assert.equal(result.temporaryParametersDeleted, true);
    assert.equal(calls.filter((c) => c.args[1] === "put-parameter").length, 3);
    assert.equal(
      calls.filter((c) => c.args[1] === "delete-parameter").length,
      3,
    );
    for (const secret of Object.values(values)) {
      assert.ok(!JSON.stringify(calls.map((c) => c.args)).includes(secret));
      assert.ok(!JSON.stringify(result).includes(secret));
      assert.ok(
        !calls
          .find((c) => c.args[1] === "send-command")
          ?.input?.includes(secret),
      );
    }
    const count = calls.length;
    await assert.rejects(
      runAwsHandoff({ ...a, approved: false }, files, fake, async () => {}),
    );
    assert.equal(calls.length, count);
    await assert.rejects(
      runAwsHandoff(
        a,
        files,
        () => {
          throw Error(values.camel);
        },
        async () => {},
      ),
      (error) => !String(error).includes(values.camel),
    );
    chmodSync(files.server, 0o644);
    assert.throws(() => privateFile(files.server));
    chmodSync(files.server, 0o600);
    const link = join(dir, "linked.env");
    symlinkSync(files.server, link);
    assert.throws(() => privateFile(link));
    await assert.rejects(
      runAwsHandoff(
        { ...a, expiresAt: "2000-01-01T00:00:00.000Z" },
        files,
        fake,
        async () => {},
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test("root receiver binds instance principal, writes private env files without enabling gateway or printing keys", () => {
  const dir = mkdtempSync(join(tmpdir(), "aws-receiver-"));
  const paths = { web: join(dir, "web.env"), runner: join(dir, "runner.env") };
  const a = {
    approved: true as const,
    account: "904534089871" as const,
    region: "us-west-2" as const,
    instanceId: "i-00000000000000001",
    previewId: randomUUID(),
    subnetId: "subnet-0d2ba022cbf0799a7" as const,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  };
  const values: Record<string, string> = {
    camel: "synthetic-camel-key",
    discord: "synthetic-discord-key",
    password: "synthetic-owner-password",
  };
  writeFileSync(
    paths.web,
    "HOSTING_MODE=gvisor\nAUTH_PASSWORD=\nCAMELAI_API_KEY=\n",
    { mode: 0o600 },
  );
  writeFileSync(paths.runner, "GATEWAY_MODE=disabled\nDISCORD_TOKEN=\n", {
    mode: 0o600,
  });
  const fake: Cli = (args) =>
    args[0] === "sts"
      ? JSON.stringify({
          Account: a.account,
          Arn: "arn:aws:sts::904534089871:assumed-role/preview/" + a.instanceId,
        })
      : JSON.stringify({
          Parameter: {
            Name: args[args.indexOf("--name") + 1],
            Value: values[args[args.indexOf("--name") + 1].split("/").at(-1)!],
          },
        });
  try {
    const result = receiveAwsSecrets(a, paths, fake);
    assert.equal(result.privateFiles, true);
    const runner = parseEnv(readFileSync(paths.runner, "utf8")),
      web = parseEnv(readFileSync(paths.web, "utf8"));
    assert.equal(runner.GATEWAY_MODE, "disabled");
    assert.equal(runner.DISCORD_TOKEN, values.discord);
    assert.equal(web.CAMELAI_API_KEY, values.camel);
    for (const secret of Object.values(values))
      assert.ok(!JSON.stringify(result).includes(secret));
    assert.throws(() =>
      receiveAwsSecrets(a, paths, () =>
        JSON.stringify({ Account: a.account, Arn: "wrong" }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
