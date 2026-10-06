// User-operated only after exact AWS hosting/key-transfer approval. No secrets
// in argv, console, SSM command text or returned status. Tests inject a fake CLI.
import { execFileSync } from "node:child_process";
import { readFileSync, lstatSync } from "node:fs";
import { parseEnv } from "node:util";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { z } from "zod";
export const Approval = z
  .object({
    approved: z.literal(true),
    account: z.literal("904534089871"),
    region: z.literal("us-west-2"),
    instanceId: z.string().regex(/^i-[a-f0-9]{17}$/),
    previewId: z.string().uuid(),
    subnetId: z.literal("subnet-0d2ba022cbf0799a7"),
    expiresAt: z.string().datetime(),
  })
  .strict();
export type Approval = z.infer<typeof Approval>;
export const prefix = (a: Approval) =>
  `/camel-bots-preview/${a.instanceId}/${a.previewId}`;
export function privateFile(path: string) {
  const s = lstatSync(path);
  if (!s.isFile() || (s.mode & 0o777) !== 0o600)
    throw Error("Private regular mode-600 file required");
  return readFileSync(path, "utf8");
}
export type Cli = (args: string[], input?: string) => string;
export const cli: Cli = (args, input) =>
  execFileSync("aws", args, {
    input,
    encoding: "utf8",
    timeout: 30000,
    maxBuffer: 32768,
    stdio: ["pipe", "pipe", "pipe"],
  });
export const safeValue = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9._~!@%+=:/-]+$/.test(value);
export async function runAwsHandoff(
  raw: unknown,
  files: { server: string; discord: string },
  invoke: Cli = cli,
  delay = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, ms)),
) {
  try {
    const a = Approval.parse(raw);
    const until = Date.parse(a.expiresAt);
    if (until <= Date.now() || until > Date.now() + 86400000)
      throw Error("Approval expired");
    const identity = JSON.parse(
      invoke(["sts", "get-caller-identity", "--output", "json"]),
    );
    if (identity.Account !== a.account) throw Error("Account mismatch");
    const instances = JSON.parse(
      invoke([
        "ec2",
        "describe-instances",
        "--region",
        a.region,
        "--instance-ids",
        a.instanceId,
        "--output",
        "json",
      ]),
    );
    const host = instances.Reservations?.[0]?.Instances?.[0];
    if (
      host?.InstanceId !== a.instanceId ||
      host.State?.Name !== "running" ||
      host.SubnetId !== a.subnetId ||
      host.PublicIpAddress ||
      !host.Tags?.some(
        (t: any) => t.Key === "CamelBotsPreview" && t.Value === a.previewId,
      )
    )
      throw Error("Preview identity mismatch");
    const server = parseEnv(privateFile(files.server)),
      discord = parseEnv(privateFile(files.discord));
    const values = {
      camel: server.CAMELAI_API_KEY,
      discord: discord.DISCORD_TOKEN,
      password: server.AUTH_PASSWORD,
    };
    if (
      !safeValue(values.camel) ||
      !safeValue(values.discord) ||
      !safeValue(values.password) ||
      values.password.length < 12 ||
      discord.DISCORD_GUILD_ID !== "1556799757756661770"
    )
      throw Error("Required local readiness missing");
    const params = Object.entries(values).map(([name, Value]) => ({
      Name: prefix(a) + "/" + name,
      Value,
      Type: "SecureString",
      Overwrite: false,
    }));
    for (const param of params)
      invoke(
        [
          "ssm",
          "put-parameter",
          "--region",
          a.region,
          "--cli-input-json",
          "file:///dev/stdin",
          "--output",
          "json",
        ],
        JSON.stringify(param),
      );
    const command = JSON.parse(
      invoke(
        [
          "ssm",
          "send-command",
          "--region",
          a.region,
          "--cli-input-json",
          "file:///dev/stdin",
          "--output",
          "json",
        ],
        JSON.stringify({
          InstanceIds: [a.instanceId],
          DocumentName: "AWS-RunShellScript",
          TimeoutSeconds: 120,
          Parameters: {
            commands: [
              "set +x; /usr/bin/node --import tsx /opt/camel-bots/scripts/receive-aws-secrets.ts /etc/camel-bots/approval.json",
            ],
          },
        }),
      ),
    );
    let received = false;
    for (let i = 0; i < 30; i++) {
      await delay(2000);
      let result: any;
      try {
        result = JSON.parse(
          invoke([
            "ssm",
            "get-command-invocation",
            "--region",
            a.region,
            "--command-id",
            command.Command.CommandId,
            "--instance-id",
            a.instanceId,
            "--output",
            "json",
          ]),
        );
      } catch {
        continue;
      }
      if (["Failed", "Cancelled", "TimedOut"].includes(result.Status))
        throw Error("Receiver failed");
      if (result.Status === "Success") {
        const status = JSON.parse(result.StandardOutputContent);
        received = [
          "camelRunKeyEntered",
          "discordTokenEntered",
          "ownerPasswordEntered",
          "privateFiles",
        ].every((k) => status[k] === true);
        break;
      }
    }
    if (!received) throw Error("Receiver confirmation unavailable");
    for (const param of params)
      invoke([
        "ssm",
        "delete-parameter",
        "--region",
        a.region,
        "--name",
        param.Name,
      ]);
    return {
      camelRunKeyEntered: true,
      discordTokenEntered: true,
      ownerPasswordEntered: true,
      privateFiles: true,
      temporaryParametersDeleted: true,
    };
  } catch {
    throw Error(
      "AWS secure handoff incomplete; inspect only parameter metadata and readiness securely. No credentials printed.",
    );
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const config = JSON.parse(privateFile(".data/aws-preview-approval.json"));
    const prompt = createInterface({
      input: process.stdin,
      output: process.stdout,
    });
    const answer = await prompt.question(
      "Approved private AWS instance and encrypted key transfer only. Type STAGE AND INSTALL: ",
    );
    prompt.close();
    if (answer !== "STAGE AND INSTALL") throw Error("Cancelled");
    console.log(
      JSON.stringify(
        await runAwsHandoff(config, {
          server: ".env.local",
          discord: ".data/discord-secrets.env",
        }),
      ),
    );
  } catch {
    console.error(
      "Secure handoff did not complete. Credentials were not displayed; reconcile temporary parameter metadata before retrying.",
    );
    process.exitCode = 1;
  }
}
