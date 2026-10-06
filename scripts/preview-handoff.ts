import {
  type HostApproval,
  allowanceWithinHost,
  allowanceExpired,
} from "./host-config.ts";
// Minimum-secret public pilot handoff. No .env discovery, Discord/model tokens,
// role grants or provider registration. Only invoke after exact transfer approval.
import { writeFileSync, lstatSync } from "node:fs";
import { currentApproval, minimumCredentials } from "./preview-config.ts";
import { cli, privateFile, type Cli } from "./secure-aws-handoff.ts";
import { verifyHost, metadata } from "./verify-preview-host.ts";
export const parameterName = (a: HostApproval) =>
  `/camel-bots-pilot/${a.previewId}/${minimumCredentials(a)[0] || "oidc.secret"}`;
export function verifyPreviewAws(a: HostApproval, invoke: Cli = cli) {
  const identity = JSON.parse(
    invoke(["sts", "get-caller-identity", "--output", "json"]),
  );
  if (identity.Account !== a.account) throw Error("Approved account mismatch");
  const result = JSON.parse(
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
  const hosts = result.Reservations?.flatMap((r: any) => r.Instances || []),
    h = hosts?.[0];
  if (
    hosts?.length !== 1 ||
    h.InstanceId !== a.instanceId ||
    h.State?.Name !== "running" ||
    h.SubnetId !== a.subnetId ||
    h.PublicIpAddress ||
    h.InstanceType !== "c6a.large" ||
    h.SecurityGroups?.length !== 1 ||
    h.SecurityGroups[0].GroupId !== a.securityGroupId ||
    h.IamInstanceProfile?.Arn !==
      `arn:aws:iam::${a.account}:instance-profile/${a.instanceProfile}` ||
    h.MetadataOptions?.HttpTokens !== "required" ||
    h.MetadataOptions?.HttpPutResponseHopLimit !== 1 ||
    h.BlockDeviceMappings?.length !== 1 ||
    h.BlockDeviceMappings[0].Ebs?.DeleteOnTermination !== false ||
    !h.Tags?.some(
      (t: any) =>
        t.Key ===
          (a.expiresAt === null ? "CamelBotsDeployment" : "CamelBotsPreview") &&
        t.Value === a.previewId,
    ) ||
    (a.expiresAt === null
      ? !h.Tags?.some((t: any) => t.Key === "Mode" && t.Value === "ongoing") ||
        h.Tags?.some((t: any) => t.Key === "ExpiresAt")
      : !h.Tags?.some(
          (t: any) => t.Key === "ExpiresAt" && t.Value === a.expiresAt,
        ))
  )
    throw Error("Approved persistent host binding mismatch");
  const attributes = JSON.parse(
    invoke([
      "ec2",
      "describe-instance-attribute",
      "--region",
      a.region,
      "--instance-id",
      a.instanceId,
      "--attribute",
      "instanceInitiatedShutdownBehavior",
      "--output",
      "json",
    ]),
  );
  if (
    attributes.InstanceId !== a.instanceId ||
    attributes.InstanceInitiatedShutdownBehavior?.Value !== "stop"
  )
    throw Error("Shutdown must stop compute and preserve data");
  const volume = JSON.parse(
    invoke([
      "ec2",
      "describe-volumes",
      "--region",
      a.region,
      "--volume-ids",
      h.BlockDeviceMappings[0].Ebs.VolumeId,
      "--output",
      "json",
    ]),
  ).Volumes;
  if (
    volume?.length !== 1 ||
    !volume[0].Encrypted ||
    volume[0].Size !== 16 ||
    volume[0].VolumeType !== "gp3" ||
    volume[0].Attachments?.length !== 1 ||
    volume[0].Attachments[0].InstanceId !== a.instanceId
  )
    throw Error("Approved encrypted persistent volume binding mismatch");
}
export function handoffOidcSecret(
  raw: unknown,
  path: string | undefined,
  invoke: Cli = cli,
) {
  try {
    const a = currentApproval(raw);
    verifyPreviewAws(a, invoke);
    if (!minimumCredentials(a).length) {
      if (path) throw Error("No secret approved for public client");
      return { staged: 0 };
    }
    if (!path) throw Error("Selected private credential required");
    const value = privateFile(path).trim();
    if (!value || value.length > 4096 || /[\r\n\0]/.test(value))
      throw Error("Invalid private credential");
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
      JSON.stringify({
        Name: parameterName(a),
        Value: value,
        Type: "SecureString",
        Overwrite: false,
      }),
    );
    // Transfer/receiver is a separate operator step. Caller removes the exact
    // parameter and temporary read policy after verified receipt, even on failure.
    return { staged: 1, parameter: parameterName(a), receiptPending: true };
  } catch {
    throw Error(
      "Minimum-secret handoff refused; inspect approved metadata privately",
    );
  }
}
export async function receiveOidcSecret(
  raw: unknown,
  destination: string,
  invoke: Cli = cli,
) {
  try {
    const a = currentApproval(raw);
    verifyHost(a, await metadata());
    if (
      !minimumCredentials(a).length ||
      destination !== "/etc/camel-bots/" + minimumCredentials(a)[0]
    )
      throw Error("Unapproved credential destination");
    const directory = lstatSync("/etc/camel-bots");
    if (
      !directory.isDirectory() ||
      directory.uid !== 0 ||
      (directory.mode & 0o022) !== 0
    )
      throw Error("Trusted credential directory required");
    const result = JSON.parse(
      invoke([
        "ssm",
        "get-parameter",
        "--region",
        a.region,
        "--name",
        parameterName(a),
        "--with-decryption",
        "--output",
        "json",
      ]),
    );
    const value = result.Parameter?.Value;
    if (
      result.Parameter?.Name !== parameterName(a) ||
      result.Parameter.Type !== "SecureString" ||
      typeof value !== "string" ||
      !value ||
      value.length > 4096 ||
      /[\r\n\0]/.test(value)
    )
      throw Error("Invalid credential receipt");
    writeFileSync(destination, value + "\n", { mode: 0o600, flag: "wx" });
    return { received: 1 };
  } catch {
    throw Error("Private credential receipt refused");
  }
}
// Keep the previous operator helper exports as aliases; selected credentials,
// not the historical name, determine the exact upload/receiver scope.
export const handoffIdentitySecret = handoffOidcSecret;
export const receiveIdentitySecret = receiveOidcSecret;
