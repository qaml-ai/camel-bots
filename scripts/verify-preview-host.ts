import {
  type HostApproval,
  allowanceWithinHost,
  allowanceExpired,
} from "./host-config.ts";
import { fileURLToPath } from "node:url";
import { readApproval } from "./preview-config.ts";
type Host = {
  account: string;
  region: string;
  instanceId: string;
  subnetId: string;
  groups: string[];
  profileArn: string;
};
export function verifyHost(a: HostApproval, h: Host) {
  if (
    h.account !== a.account ||
    h.region !== a.region ||
    h.instanceId !== a.instanceId ||
    h.subnetId !== a.subnetId ||
    h.groups.length !== 1 ||
    h.groups[0] !== a.securityGroupId ||
    h.profileArn !==
      `arn:aws:iam::${a.account}:instance-profile/${a.instanceProfile}`
  )
    throw Error("Approved pilot host binding mismatch");
}
export async function metadata() {
  if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw Error("Approved Linux root metadata verifier required");
  const base = "http://169.254.169.254/latest/",
    timeout = () => AbortSignal.timeout(5000);
  const tokenResponse = await fetch(base + "api/token", {
    method: "PUT",
    headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
    signal: timeout(),
  });
  if (!tokenResponse.ok) throw Error("IMDSv2 unavailable");
  const token = await tokenResponse.text();
  const get = async (path: string) => {
    const r = await fetch(base + path, {
      headers: { "X-aws-ec2-metadata-token": token },
      signal: timeout(),
    });
    if (!r.ok) throw Error("Pilot metadata unavailable");
    return r.text();
  };
  const document = JSON.parse(await get("dynamic/instance-identity/document"));
  const mac = (await get("meta-data/network/interfaces/macs/")).trim();
  if (!/^[a-f0-9:]{17}\/$/.test(mac))
    throw Error("Exactly one network interface required");
  const subnetId = (
    await get("meta-data/network/interfaces/macs/" + mac + "subnet-id")
  ).trim();
  const vpcId = (
    await get("meta-data/network/interfaces/macs/" + mac + "vpc-id")
  ).trim();
  const groups = (
    await get("meta-data/network/interfaces/macs/" + mac + "security-group-ids")
  )
    .trim()
    .split(/\s+/);
  // Role credentials are never requested or handed to either application UID.
  const info = JSON.parse(await get("meta-data/iam/info"));
  return {
    account: document.accountId,
    region: document.region,
    instanceId: document.instanceId,
    subnetId,
    vpcId,
    groups,
    profileArn: info.InstanceProfileArn,
  };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  verifyHost(readApproval(process.argv[2]), await metadata());
  console.log("Approved pilot host binding verified; no credentials retrieved");
}
