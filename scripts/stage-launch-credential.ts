// Explicit operator command; selected private file values never reach argv/logs.
import { fileURLToPath } from "node:url";
import { readLaunchApproval } from "./launch-config.ts";
import {
  launchParameter,
  launchReadPolicy,
  stageLaunchCredential,
} from "./launch-handoff.ts";
import { verifyLaunchInfrastructure } from "./verify-launch-infrastructure.ts";

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const [, , approvalPath, name, operation, path] = process.argv;
    if (
      !approvalPath ||
      !name ||
      !["preflight", "policy", "stage"].includes(operation) ||
      process.argv.length !== (operation === "stage" ? 6 : 5)
    )
      throw Error();
    const approval = readLaunchApproval(approvalPath);
    launchParameter(approval, name);
    verifyLaunchInfrastructure(approval, undefined, "staged");
    console.log(
      JSON.stringify(
        operation === "stage"
          ? stageLaunchCredential(approval, name, path)
          : operation === "policy"
            ? launchReadPolicy(approval, name)
            : {
                infrastructureVerified: true,
                selectedCredential: name,
                credentialRequested: false,
              },
      ),
    );
  } catch {
    console.error(
      "Selected private staging command refused; no credential values displayed.",
    );
    process.exitCode = 1;
  }
}
