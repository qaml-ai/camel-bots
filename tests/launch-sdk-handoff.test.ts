import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GetParameterCommand,
  type SSMClientConfig,
  type SSMClient,
} from "@aws-sdk/client-ssm";
import { sdkLaunchReader } from "../scripts/receive-launch-credential-sdk.ts";
import {
  launchParameter,
  launchReadPolicy,
} from "../scripts/launch-handoff.ts";
import { approval } from "./helpers/launch.ts";

test("SDK receipt requests only the selected exact parameter with fixed HTTPS and IMDSv2 credentials", async () => {
  const a = approval();
  let options: SSMClientConfig | undefined;
  let requests = 0,
    destroyed = 0;
  const reader = sdkLaunchReader((config) => {
    options = config;
    return {
      send: async (
        command: GetParameterCommand,
        requestOptions: { abortSignal: AbortSignal },
      ) => {
        requests++;
        assert(command instanceof GetParameterCommand);
        assert.deepEqual(command.input, {
          Name: launchParameter(a, "discord-oauth.secret"),
          WithDecryption: true,
        });
        assert.equal(requestOptions.abortSignal.aborted, false);
        return {
          Parameter: {
            Name: command.input.Name,
            Type: "SecureString",
            Value: "synthetic-private-fixture",
          },
        };
      },
      destroy: () => {
        destroyed++;
      },
    } as unknown as Pick<SSMClient, "send" | "destroy">;
  });
  const result = await reader(a, "discord-oauth.secret");
  assert.equal(requests, 1);
  assert.equal(destroyed, 1);
  assert.equal(options?.endpoint, "https://ssm.us-west-2.amazonaws.com");
  assert.equal(options?.region, "us-west-2");
  assert.equal(options?.maxAttempts, 1);
  assert.equal(typeof options?.credentials, "function");
  assert.deepEqual(options?.requestHandler, {
    connectionTimeout: 2000,
    requestTimeout: 10000,
  });
  assert.equal(
    (result as { Parameter: { Value: string } }).Parameter.Value,
    "synthetic-private-fixture",
  );
  await assert.rejects(
    reader(a, "../foreign-secret"),
    /^Error: Selected private SDK parameter receipt refused$/,
  );
  assert.equal(requests, 1);
});

test("SDK receipt sanitizes provider errors and refuses metadata endpoint overrides before creating a client", async () => {
  const a = approval();
  let creates = 0,
    destroys = 0;
  const reader = sdkLaunchReader(() => {
    creates++;
    return {
      send: async () => {
        throw Error("synthetic-private-fixture and provider details");
      },
      destroy: () => {
        destroys++;
      },
    } as unknown as Pick<SSMClient, "send" | "destroy">;
  });
  await assert.rejects(
    reader(a, "discord.token"),
    /^Error: Selected private SDK parameter receipt refused$/,
  );
  assert.equal(destroys, 1);
  const previous = process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;
  try {
    process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT =
      "https://unapproved.invalid";
    await assert.rejects(
      reader(a, "discord.token"),
      /^Error: Selected private SDK parameter receipt refused$/,
    );
    assert.equal(creates, 1);
  } finally {
    if (previous === undefined)
      delete process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;
    else process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT = previous;
  }
});

test("selected handoff permission can expire within twenty minutes and never broadens beyond one parameter", () => {
  const a = approval(),
    now = Date.now(),
    expiry = new Date(now + 19 * 60000).toISOString();
  const policy = launchReadPolicy(a, "camelrun.key", expiry, now);
  assert.equal(policy.Statement.length, 1);
  assert.deepEqual(policy.Statement[0].Action, ["ssm:GetParameter"]);
  assert.equal(
    policy.Statement[0].Resource,
    `arn:aws:ssm:us-west-2:904534089871:parameter${launchParameter(a, "camelrun.key")}`,
  );
  assert.deepEqual(policy.Statement[0].Condition, {
    DateLessThan: { "aws:CurrentTime": expiry },
  });
  assert.deepEqual(
    launchReadPolicy(a, "camelrun.key", undefined, now).Statement[0].Condition,
    {
      DateLessThan: {
        "aws:CurrentTime": new Date(now + 20 * 60000).toISOString(),
      },
    },
  );
  for (const invalid of [
    "not a timestamp",
    new Date(now).toISOString(),
    new Date(now + 20 * 60000 + 1).toISOString(),
  ])
    assert.throws(
      () => launchReadPolicy(a, "camelrun.key", invalid, now),
      /expire within twenty/,
    );
});
