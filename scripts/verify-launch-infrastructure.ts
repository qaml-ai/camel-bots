// Read-only operator preflight. Does not create networks, roles or buckets.
import { currentLaunchApproval } from "./launch-config.ts";
import { verifyPreviewAws } from "./preview-handoff.ts";
import { cli, type Cli } from "./secure-aws-handoff.ts";
export function verifyLaunchInfrastructure(
  raw: unknown,
  invoke: Cli = cli,
  phase: "active" | "staged" = "active",
) {
  const a = currentLaunchApproval(raw);
  verifyPreviewAws(a.host, invoke);
  const get = (args: string[]) =>
    JSON.parse(
      invoke([...args, "--region", a.host.region, "--output", "json"]),
    );
  const subnetIds = [a.host.subnetId, ...a.infrastructure.publicSubnetIds];
  const subnets = get([
    "ec2",
    "describe-subnets",
    "--subnet-ids",
    ...subnetIds,
  ]).Subnets;
  if (
    !Array.isArray(subnets) ||
    subnets.length !== 3 ||
    subnetIds.some(
      (id) =>
        !subnets.some(
          (s) => s.SubnetId === id && s.VpcId === a.infrastructure.vpcId,
        ),
    ) ||
    new Set(
      subnets
        .filter((s) => a.infrastructure.publicSubnetIds.includes(s.SubnetId))
        .map((s) => s.AvailabilityZone),
    ).size !== 2
  )
    throw Error("Dedicated subnet/VPC bindings differ from approval");
  const nat = get([
    "ec2",
    "describe-nat-gateways",
    "--nat-gateway-ids",
    a.infrastructure.natGatewayId,
  ]).NatGateways;
  if (
    nat?.length !== 1 ||
    nat[0].VpcId !== a.infrastructure.vpcId ||
    !a.infrastructure.publicSubnetIds.includes(nat[0].SubnetId) ||
    nat[0].State !== "available"
  )
    throw Error("Dedicated egress differs from approval");
  const lbs = get([
    "elbv2",
    "describe-load-balancers",
    "--load-balancer-arns",
    a.infrastructure.albArn,
  ]).LoadBalancers;
  const lb = lbs?.[0];
  if (
    lbs?.length !== 1 ||
    lb.LoadBalancerArn !== a.infrastructure.albArn ||
    lb.Type !== "application" ||
    lb.Scheme !== "internet-facing" ||
    lb.VpcId !== a.infrastructure.vpcId ||
    JSON.stringify([...lb.SecurityGroups].sort()) !==
      JSON.stringify([a.infrastructure.albSecurityGroupId]) ||
    JSON.stringify(
      lb.AvailabilityZones.map((z: { SubnetId: string }) => z.SubnetId).sort(),
    ) !== JSON.stringify([...a.infrastructure.publicSubnetIds].sort())
  )
    throw Error("Dedicated ALB differs from approval");
  const groups = get([
    "elbv2",
    "describe-target-groups",
    "--target-group-arns",
    a.infrastructure.targetGroupArn,
  ]).TargetGroups;
  if (
    groups?.length !== 1 ||
    groups[0].VpcId !== a.infrastructure.vpcId ||
    groups[0].Protocol !== "HTTP" ||
    groups[0].Port !== 4310 ||
    (JSON.stringify(groups[0].LoadBalancerArns) !==
      JSON.stringify([a.infrastructure.albArn]) &&
      !(phase === "staged" && groups[0].LoadBalancerArns?.length === 0))
  )
    throw Error("Dedicated backend differs from approval");
  if (phase === "staged") {
    // Secret preparation must work while the backend is deliberately fenced.
    // Verify every listener and rule rather than attaching an active route.
    const listeners = get([
      "elbv2",
      "describe-listeners",
      "--load-balancer-arn",
      a.infrastructure.albArn,
    ]).Listeners;
    const blocked = (actions: any[]) =>
      Array.isArray(actions) &&
      actions.length === 1 &&
      actions[0].Type === "fixed-response" &&
      actions[0].FixedResponseConfig?.StatusCode === "503";
    if (
      !Array.isArray(listeners) ||
      listeners.length !== 2 ||
      !listeners.some((l) => l.Protocol === "HTTP" && l.Port === 80) ||
      !listeners.some(
        (l) =>
          l.Protocol === "HTTPS" &&
          l.Port === 443 &&
          l.Certificates?.length === 1 &&
          l.Certificates[0].CertificateArn === a.infrastructure.certificateArn,
      ) ||
      listeners.some((l) => !blocked(l.DefaultActions))
    )
      throw Error("Staged launch must keep every public listener fenced");
    for (const listener of listeners) {
      const rules = get([
        "elbv2",
        "describe-rules",
        "--listener-arn",
        listener.ListenerArn,
      ]).Rules;
      if (
        !Array.isArray(rules) ||
        rules.length === 0 ||
        rules.some((r) => !blocked(r.Actions))
      )
        throw Error("Staged launch contains an unfenced public rule");
    }
  }
  const cert = get([
    "acm",
    "describe-certificate",
    "--certificate-arn",
    a.infrastructure.certificateArn,
  ]).Certificate;
  if (
    cert?.DomainName !== "bots.camelai.com" ||
    cert.Status !== "ISSUED" ||
    JSON.stringify(cert.SubjectAlternativeNames) !==
      JSON.stringify(["bots.camelai.com"]) ||
    JSON.stringify(cert.InUseBy) !== JSON.stringify([a.infrastructure.albArn])
  )
    throw Error("Host-specific launch certificate differs from approval");
  const bucketArgs = [
    "--bucket",
    a.source.bucket,
    "--expected-bucket-owner",
    a.host.account,
  ];
  const location = get(["s3api", "get-bucket-location", ...bucketArgs]);
  const publicAccess = get([
    "s3api",
    "get-public-access-block",
    ...bucketArgs,
  ]).PublicAccessBlockConfiguration;
  const encryption = get(["s3api", "get-bucket-encryption", ...bucketArgs])
    .ServerSideEncryptionConfiguration?.Rules;
  if (
    location.LocationConstraint !== a.source.region ||
    ![
      "BlockPublicAcls",
      "IgnorePublicAcls",
      "BlockPublicPolicy",
      "RestrictPublicBuckets",
    ].every((k) => publicAccess?.[k] === true) ||
    encryption?.length !== 1 ||
    encryption[0].ApplyServerSideEncryptionByDefault?.SSEAlgorithm !== "AES256"
  )
    throw Error("Dedicated private source bucket differs from approval");
  return { verified: true, readOnly: true };
}
