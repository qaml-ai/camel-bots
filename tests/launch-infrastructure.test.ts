import { test } from "node:test";
import assert from "node:assert/strict";
import { approval } from "./helpers/launch.ts";
import { verifyLaunchInfrastructure } from "../scripts/verify-launch-infrastructure.ts";
test("dedicated launch preflight rejects substituted network/ALB/wildcard certificate and public/foreign source bucket before secret staging", () => {
  const a = approval();
  let fault = "",
    staged = false;
  const invoke = (args: string[], input?: string) => {
    assert.equal(input, undefined);
    const operation = args[1];
    let result: unknown;
    switch (operation) {
      case "get-caller-identity":
        result = { Account: a.host.account };
        break;
      case "describe-instances":
        result = {
          Reservations: [
            {
              Instances: [
                {
                  InstanceId: a.host.instanceId,
                  State: { Name: "running" },
                  SubnetId: a.host.subnetId,
                  InstanceType: "c6a.large",
                  SecurityGroups: [{ GroupId: a.host.securityGroupId }],
                  IamInstanceProfile: {
                    Arn: `arn:aws:iam::${a.host.account}:instance-profile/${a.host.instanceProfile}`,
                  },
                  MetadataOptions: {
                    HttpTokens: "required",
                    HttpPutResponseHopLimit: 1,
                  },
                  BlockDeviceMappings: [
                    {
                      Ebs: {
                        VolumeId: "vol-00000000000000001",
                        DeleteOnTermination: false,
                      },
                    },
                  ],
                  Tags: [
                    { Key: "CamelBotsDeployment", Value: a.host.previewId },
                    { Key: "Mode", Value: "ongoing" },
                  ],
                },
              ],
            },
          ],
        };
        break;
      case "describe-instance-attribute":
        result = {
          InstanceId: a.host.instanceId,
          InstanceInitiatedShutdownBehavior: { Value: "stop" },
        };
        break;
      case "describe-volumes":
        result = {
          Volumes: [
            {
              Encrypted: true,
              Size: 16,
              VolumeType: "gp3",
              Attachments: [{ InstanceId: a.host.instanceId }],
            },
          ],
        };
        break;
      case "describe-subnets":
        result = {
          Subnets: [a.host.subnetId, ...a.infrastructure.publicSubnetIds].map(
            (id, i) => ({
              SubnetId: id,
              VpcId:
                fault === "network"
                  ? "vpc-0df695a36bbb5a37f"
                  : a.infrastructure.vpcId,
              AvailabilityZone: i === 2 ? "us-west-2b" : "us-west-2a",
            }),
          ),
        };
        break;
      case "describe-nat-gateways":
        result = {
          NatGateways: [
            {
              VpcId: a.infrastructure.vpcId,
              SubnetId: a.infrastructure.publicSubnetIds[0],
              State: "available",
            },
          ],
        };
        break;
      case "describe-load-balancers":
        result = {
          LoadBalancers: [
            {
              LoadBalancerArn: a.infrastructure.albArn,
              Type: "application",
              Scheme: "internet-facing",
              VpcId:
                fault === "alb"
                  ? "vpc-0df695a36bbb5a37f"
                  : a.infrastructure.vpcId,
              SecurityGroups: [a.infrastructure.albSecurityGroupId],
              AvailabilityZones: a.infrastructure.publicSubnetIds.map(
                (SubnetId) => ({ SubnetId }),
              ),
            },
          ],
        };
        break;
      case "describe-target-groups":
        result = {
          TargetGroups: [
            {
              VpcId: a.infrastructure.vpcId,
              Protocol: "HTTP",
              Port: 4310,
              LoadBalancerArns: staged ? [] : [a.infrastructure.albArn],
            },
          ],
        };
        break;
      case "describe-listeners":
        result = {
          Listeners: [80, 443].map((port) => ({
            ListenerArn: `listener-${port}`,
            Port: port,
            Protocol: port === 443 ? "HTTPS" : "HTTP",
            Certificates:
              port === 443
                ? [{ CertificateArn: a.infrastructure.certificateArn }]
                : undefined,
            DefaultActions: [
              {
                Type: fault === "listener" ? "forward" : "fixed-response",
                FixedResponseConfig: { StatusCode: "503" },
              },
            ],
          })),
        };
        break;
      case "describe-rules":
        result = {
          Rules: [
            {
              Actions: [
                {
                  Type: fault === "rule" ? "forward" : "fixed-response",
                  FixedResponseConfig: { StatusCode: "503" },
                },
              ],
            },
          ],
        };
        break;
      case "describe-certificate":
        result = {
          Certificate: {
            DomainName:
              fault === "certificate" ? "*.camelai.com" : "bots.camelai.com",
            Status: "ISSUED",
            SubjectAlternativeNames: ["bots.camelai.com"],
            InUseBy: [a.infrastructure.albArn],
          },
        };
        break;
      case "get-bucket-location":
        assert(args.includes(a.source.bucket));
        assert(args.includes("--expected-bucket-owner"));
        result = {
          LocationConstraint: fault === "bucket" ? "us-east-1" : "us-west-2",
        };
        break;
      case "get-public-access-block":
        result = {
          PublicAccessBlockConfiguration: {
            BlockPublicAcls: true,
            IgnorePublicAcls: true,
            BlockPublicPolicy: fault !== "public",
            RestrictPublicBuckets: true,
          },
        };
        break;
      case "get-bucket-encryption":
        result = {
          ServerSideEncryptionConfiguration: {
            Rules: [
              {
                ApplyServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" },
              },
            ],
          },
        };
        break;
      default:
        throw Error("Mutation or unapproved metadata operation: " + operation);
    }
    return JSON.stringify(result);
  };
  assert.deepEqual(verifyLaunchInfrastructure(a, invoke), {
    verified: true,
    readOnly: true,
  });
  staged = true;
  assert.throws(() => verifyLaunchInfrastructure(a, invoke), /backend differs/);
  assert.deepEqual(verifyLaunchInfrastructure(a, invoke, "staged"), {
    verified: true,
    readOnly: true,
  });
  for (const bad of ["listener", "rule"]) {
    fault = bad;
    assert.throws(
      () => verifyLaunchInfrastructure(a, invoke, "staged"),
      /fenced|unfenced/,
    );
  }
  staged = false;
  for (const bad of ["network", "alb", "certificate", "bucket", "public"]) {
    fault = bad;
    assert.throws(
      () => verifyLaunchInfrastructure(a, invoke),
      /differs|bindings differ/,
    );
  }
});
