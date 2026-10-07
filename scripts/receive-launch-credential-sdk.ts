// Operator-only receipt. No environment discovery, shell secret arguments,
// credential logging, default credential chain, or application activation.
import {
  GetParameterCommand,
  SSMClient,
  type SSMClientConfig,
} from "@aws-sdk/client-ssm";
import { fromInstanceMetadata } from "@smithy/credential-provider-imds";
import { fileURLToPath } from "node:url";
import { lstatSync } from "node:fs";
import { readLaunchApproval, type LaunchApproval } from "./launch-config.ts";
import { metadata, verifyHost } from "./verify-preview-host.ts";
import {
  LaunchReceiptError,
  receiptError,
  receiptDiagnostic,
} from "./launch-receipt-errors.ts";
import {
  launchParameter,
  receiveLaunchCredential,
  type LaunchParameterReader,
} from "./launch-handoff.ts";

type ParameterClient = Pick<SSMClient, "send" | "destroy">;
export function sdkLaunchReader(
  create: (options: SSMClientConfig) => ParameterClient = (options) =>
    new SSMClient(options),
  delay: (ms: number) => Promise<void> = (ms) =>
    new Promise((resolve) => setTimeout(resolve, ms)),
): LaunchParameterReader {
  return async (approval, name) => {
    let client: ParameterClient | undefined;
    try {
      const parameter = launchParameter(approval, name);
      if (
        approval.host.region !== "us-west-2" ||
        process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT ||
        process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT_MODE
      )
        throw Error();
      client = create({
        region: approval.host.region,
        endpoint: "https://ssm.us-west-2.amazonaws.com",
        maxAttempts: 1,
        credentials: fromInstanceMetadata({
          timeout: 2000,
          maxRetries: 0,
          ec2MetadataV1Disabled: true,
        }),
        requestHandler: { connectionTimeout: 2000, requestTimeout: 10000 },
      });
      // IAM permission changes are eventually consistent. Retry only a denied
      // read of this exact selected parameter, before any file write. No grant
      // changes, alternate credentials, names or endpoints are attempted.
      const deadline = Date.now() + 75000;
      const waits = [5000, 10000, 20000];
      for (let attempt = 0; attempt < 4; attempt++) {
        const remaining = deadline - Date.now();
        if (remaining <= 0)
          throw new LaunchReceiptError("parameter-read", "RECEIPT_DEADLINE");
        try {
          return await client.send(
            new GetParameterCommand({ Name: parameter, WithDecryption: true }),
            { abortSignal: AbortSignal.timeout(Math.min(10000, remaining)) },
          );
        } catch (error) {
          const safe = receiptError("parameter-read", error);
          const wait = waits[attempt];
          if (
            !["AccessDenied", "AccessDeniedException"].includes(safe.code) ||
            wait === undefined
          )
            throw safe;
          if (Date.now() + wait >= deadline)
            throw new LaunchReceiptError("parameter-read", "RECEIPT_DEADLINE");
          await delay(wait);
        }
      }
      throw new LaunchReceiptError("parameter-read", "RECEIPT_DEADLINE");
    } catch (error) {
      throw receiptError("parameter-read", error);
    } finally {
      client?.destroy();
    }
  };
}

export async function verifySdkReceiver(a: LaunchApproval, name: string) {
  if (process.platform !== "linux" || process.getuid?.() !== 0) throw Error();
  launchParameter(a, name);
  verifyHost(a.host, await metadata());
  const dir = lstatSync("/etc/camel-bots");
  if (!dir.isDirectory() || dir.uid !== 0 || dir.mode & 0o022) throw Error();
  const fence = lstatSync("/var/lib/camel-bots-maintenance/.maintenance");
  if (!fence.isDirectory() || fence.uid !== 0) throw Error();
  const destination = "/etc/camel-bots/" + name;
  try {
    lstatSync(destination);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return destination;
    throw error;
  }
  throw Error(
    "Existing credential destination requires private reconciliation",
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    if (
      process.argv.length !== 5 ||
      process.argv[2] !== "/etc/camel-bots/launch-approval.json" ||
      !["preflight", "receive"].includes(process.argv[4])
    )
      throw Error();
    const approval = readLaunchApproval(process.argv[2]);
    const name = process.argv[3];
    const destination = await verifySdkReceiver(approval, name);
    if (process.argv[4] === "preflight")
      console.log(
        JSON.stringify({
          hostVerified: true,
          selectedCredential: name,
          receiverReady: true,
          credentialRequested: false,
        }),
      );
    else
      console.log(
        JSON.stringify(
          await receiveLaunchCredential(
            approval,
            name,
            destination,
            undefined,
            sdkLaunchReader(),
          ),
        ),
      );
  } catch (error) {
    console.error(receiptDiagnostic(error));
    process.exitCode = 1;
  }
}
