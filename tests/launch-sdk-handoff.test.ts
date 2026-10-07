import assert from "node:assert/strict";
import { test } from "node:test";
import {
  GetParameterCommand,
  type SSMClientConfig,
  type SSMClient,
} from "@aws-sdk/client-ssm";
import {
  LaunchReceiptError,
  receiptError,
  receiptDiagnostic,
} from "../scripts/launch-receipt-errors.ts";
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
    (error: unknown) =>
      error instanceof LaunchReceiptError && error.code === "RECEIPT_REFUSED",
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
    (error: unknown) =>
      error instanceof LaunchReceiptError && error.code === "RECEIPT_REFUSED",
  );
  assert.equal(destroys, 1);
  const previous = process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT;
  try {
    process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT =
      "https://unapproved.invalid";
    await assert.rejects(
      reader(a, "discord.token"),
      (error: unknown) =>
        error instanceof LaunchReceiptError && error.code === "RECEIPT_REFUSED",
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

test("IAM propagation retries only exact selected denied reads and closes once", async () => {
  const a = approval(),
    waits: number[] = [],
    names: string[] = [];
  let calls = 0,
    destroyed = 0;
  const reader = sdkLaunchReader(
    () =>
      ({
        send: async (command: GetParameterCommand) => {
          names.push(command.input.Name!);
          calls++;
          if (calls < 4)
            throw Object.assign(Error("synthetic-value-never-log"), {
              name: "AccessDeniedException",
            });
          return {
            Parameter: {
              Name: command.input.Name,
              Type: "SecureString",
              Value: "synthetic-value-never-log",
            },
          };
        },
        destroy: () => {
          destroyed++;
        },
      }) as unknown as Pick<SSMClient, "send" | "destroy">,
    async (ms) => {
      waits.push(ms);
    },
  );
  await reader(a, "discord-oauth.secret");
  assert.equal(calls, 4);
  assert.equal(destroyed, 1);
  assert.deepEqual(waits, [5000, 10000, 20000]);
  assert(
    names.every((name) => name === launchParameter(a, "discord-oauth.secret")),
  );
});
test("persistent access denial stops after four requests with sanitized code", async () => {
  let calls = 0,
    destroyed = 0;
  const waits: number[] = [];
  const reader = sdkLaunchReader(
    () =>
      ({
        send: async () => {
          calls++;
          throw Object.assign(Error("synthetic-secret"), {
            name: "AccessDenied",
          });
        },
        destroy: () => {
          destroyed++;
        },
      }) as unknown as Pick<SSMClient, "send" | "destroy">,
    async (ms) => {
      waits.push(ms);
    },
  );
  await assert.rejects(
    reader(approval(), "discord.token"),
    (error: unknown) =>
      error instanceof LaunchReceiptError &&
      error.stage === "parameter-read" &&
      error.code === "AccessDenied" &&
      !receiptDiagnostic(error).includes("synthetic-secret"),
  );
  assert.equal(calls, 4);
  assert.equal(destroyed, 1);
  assert.deepEqual(waits, [5000, 10000, 20000]);
});
test("timeouts, missing parameters, expired credentials and unknown failures are never retried", async () => {
  for (const name of [
    "AbortError",
    "ParameterNotFound",
    "ExpiredTokenException",
    "CredentialsProviderError",
    "synthetic-secret",
  ]) {
    let calls = 0,
      destroyed = 0;
    const reader = sdkLaunchReader(
      () =>
        ({
          send: async () => {
            calls++;
            throw Object.assign(Error("synthetic-secret"), { name });
          },
          destroy: () => {
            destroyed++;
          },
        }) as unknown as Pick<SSMClient, "send" | "destroy">,
      async () => {
        assert.fail("Unapproved retry");
      },
    );
    await assert.rejects(
      reader(approval(), "camelrun.key"),
      (error: unknown) =>
        error instanceof LaunchReceiptError &&
        error.code === (name === "synthetic-secret" ? "RECEIPT_REFUSED" : name),
    );
    assert.equal(calls, 1);
    assert.equal(destroyed, 1);
  }
});
test("receipt propagation retries enforce the absolute deadline", async (t) => {
  let now = 100000,
    calls = 0,
    destroyed = 0;
  t.mock.method(Date, "now", () => now);
  const reader = sdkLaunchReader(
    () =>
      ({
        send: async () => {
          calls++;
          throw Object.assign(Error("synthetic-secret"), {
            name: "AccessDenied",
          });
        },
        destroy: () => {
          destroyed++;
        },
      }) as unknown as Pick<SSMClient, "send" | "destroy">,
    async () => {
      now += 75001;
    },
  );
  await assert.rejects(
    reader(approval(), "discord.token"),
    (error: unknown) =>
      error instanceof LaunchReceiptError && error.code === "RECEIPT_DEADLINE",
  );
  assert.equal(calls, 1);
  assert.equal(destroyed, 1);
});
test("receipt wrappers preserve only branded safe diagnostics", () => {
  const safe = new LaunchReceiptError(
    "parameter-read",
    "AccessDeniedException",
  );
  assert.equal(receiptError("receipt-validation", safe), safe);
  assert.equal(
    receiptDiagnostic(safe),
    "Selected private SDK receiver refused [parameter-read:AccessDeniedException]; no credential values displayed.",
  );
  for (const error of [
    Object.assign(Error("synthetic-secret"), {
      name: "synthetic-secret",
      code: "synthetic-secret",
    }),
    { Value: "synthetic-secret", name: "synthetic-secret" },
  ]) {
    assert.equal(
      receiptDiagnostic(error),
      "Selected private SDK receiver refused [receiver-preflight:RECEIPT_REFUSED]; no credential values displayed.",
    );
  }
});
