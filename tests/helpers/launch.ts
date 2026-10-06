import { randomUUID } from "node:crypto";
import { currentLaunchApproval } from "../../scripts/launch-config.ts";
export function approval() {
  const id = randomUUID();
  return currentLaunchApproval({
    schemaVersion: 1,
    approved: true,
    builder: "camelrun",
    gateway: "discord",
    gatewayApplicationId: "1556800379226951682",
    paidInference: true,
    sourcePublishing: true,
    sandboxImage: "sha256:" + "a".repeat(64),
    infrastructure: {
      vpcId: "vpc-00000000000000001",
      publicSubnetIds: ["subnet-00000000000000002", "subnet-00000000000000003"],
      natGatewayId: "nat-00000000000000001",
      albSecurityGroupId: "sg-00000000000000001",
      albArn:
        "arn:aws:elasticloadbalancing:us-west-2:904534089871:loadbalancer/app/camel-bots-public/0000000000000001",
      targetGroupArn:
        "arn:aws:elasticloadbalancing:us-west-2:904534089871:targetgroup/camel-bots-public/0000000000000001",
      certificateArn:
        "arn:aws:acm:us-west-2:904534089871:certificate/00000000-0000-4000-8000-000000000001",
    },
    routes: [],
    maxProjects: 20,
    maxProjectsPerAccount: 2,
    allowPublicRehearsal: true,
    enrollment: {
      slots: 10,
      oauthScopes: ["identify", "guilds", "bot"],
      botPermissions: "3072",
      requireGuildManagement: true,
    },
    host: {
      schemaVersion: 1,
      approved: true,
      account: "904534089871",
      region: "us-west-2",
      previewId: id,
      instanceId: "i-00000000000000000",
      subnetId: "subnet-00000000000000001",
      securityGroupId: "sg-00000000000000000",
      instanceProfile: "camel-bots-preview-profile",
      shutdownBehavior: "stop",
      startsAt: new Date(Date.now() - 1000).toISOString(),
      expiresAt: new Date(Date.now() + 29 * 86400000).toISOString(),
      budgetUSD: 175,
      publicOrigin: "https://bots.camelai.com",
      audience: "public",
      exposure: "dedicated-alb",
      gateway: "disabled",
      paidInference: false,
      sourcePublishing: false,
      authProvider: "discord",
      discord: { clientId: "1556800379226951682" },
      tenants: [],
    },
    source: {
      bucket: `camel-bots-prod-904534089871-${id.replaceAll("-", "").slice(0, 12)}`,
      prefix: `camel-bots-production/${id}/source-v1`,
      region: "us-west-2",
      socket: "/run/camel-bots-source/objects.sock",
      maxBytes: 512 * 1024 * 1024,
      maxObjects: 10000,
      maxRequestsPerDay: 10000,
      maxExports: 200,
    },
    inference: {
      perRunCents: 25,
      accountRunsPerDay: 4,
      globalRunsPerDay: 8,
      totalCents: 1000,
    },
  });
}
