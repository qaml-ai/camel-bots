// Operator-only one-credential handoff. No implicit bundle, rotation or grants.
import { lstatSync, writeFileSync } from "node:fs";
import {
  currentLaunchApproval,
  launchCredentials,
  type LaunchApproval,
} from "./launch-config.ts";
import { verifyLaunchInfrastructure } from "./verify-launch-infrastructure.ts";
import { verifyHost, metadata } from "./verify-preview-host.ts";
import { cli, privateFile, type Cli } from "./secure-aws-handoff.ts";
import { receiptError } from "./launch-receipt-errors.ts";
export type LaunchParameterReader = (
  approval: LaunchApproval,
  name: string,
) => Promise<unknown>;
export function launchParameter(a: LaunchApproval, name: string) {
  if (
    ![...launchCredentials("web"), ...launchCredentials("runner")].includes(
      name,
    )
  )
    throw Error("Unapproved launch credential");
  return `/camel-bots-production/${a.host.previewId}/${name}`;
}
export function launchReadPolicy(
  a: LaunchApproval,
  name: string,
  expiresAt?: string,
  now = Date.now(),
) {
  const deadline = expiresAt ?? new Date(now + 20 * 60 * 1000).toISOString();
  if (
    !Number.isFinite(Date.parse(deadline)) ||
    Date.parse(deadline) <= now ||
    Date.parse(deadline) - now > 20 * 60 * 1000
  )
    throw Error("Selected credential grant must expire within twenty minutes");
  return {
    Version: "2012-10-17",
    Statement: [
      {
        Effect: "Allow",
        Action: ["ssm:GetParameter"],
        Resource: `arn:aws:ssm:${a.host.region}:${a.host.account}:parameter${launchParameter(a, name)}`,
        Condition: { DateLessThan: { "aws:CurrentTime": deadline } },
      },
    ],
  };
}
export function stageLaunchCredential(
  raw: unknown,
  name: string,
  path: string,
  invoke: Cli = cli,
) {
  try {
    const a = currentLaunchApproval(raw),
      parameter = launchParameter(a, name);
    verifyLaunchInfrastructure(a, invoke, "staged");
    const value = privateFile(path).trim();
    if (!value || value.length > 4096 || /[\r\n\0]/.test(value)) throw Error();
    invoke(
      [
        "ssm",
        "put-parameter",
        "--region",
        a.host.region,
        "--cli-input-json",
        "file:///dev/stdin",
        "--output",
        "json",
      ],
      JSON.stringify({
        Name: parameter,
        Value: value,
        Type: "SecureString",
        Overwrite: false,
      }),
    );
    return { staged: 1, parameter, receiptPending: true };
  } catch {
    throw Error("Selected launch credential staging refused");
  }
}
export async function receiveLaunchCredential(
  raw: unknown,
  name: string,
  destination: string,
  invoke: Cli = cli,
  readParameter?: LaunchParameterReader,
) {
  try {
    const a = currentLaunchApproval(raw),
      parameter = launchParameter(a, name);
    verifyHost(a.host, await metadata());
    if (destination !== "/etc/camel-bots/" + name) throw Error();
    const dir = lstatSync("/etc/camel-bots");
    if (!dir.isDirectory() || dir.uid !== 0 || (dir.mode & 0o022) !== 0)
      throw Error();
    const result = (
        readParameter
          ? await readParameter(a, name)
          : JSON.parse(
              invoke([
                "ssm",
                "get-parameter",
                "--region",
                a.host.region,
                "--name",
                parameter,
                "--with-decryption",
                "--output",
                "json",
              ]),
            )
      ) as { Parameter?: { Name?: string; Type?: string; Value?: unknown } },
      p = result.Parameter;
    if (
      p?.Name !== parameter ||
      p.Type !== "SecureString" ||
      typeof p.Value !== "string" ||
      !p.Value ||
      p.Value.length > 4096 ||
      /[\r\n\0]/.test(p.Value)
    )
      throw Error();
    writeFileSync(destination, p.Value + "\n", { mode: 0o600, flag: "wx" });
    return { received: 1 };
  } catch (error) {
    throw receiptError("receipt-validation", error);
  }
}
// Caller must supervise exact parameter/read-policy removal within twenty
// minutes even on failure. Receipt and cleanup are independent required steps.
