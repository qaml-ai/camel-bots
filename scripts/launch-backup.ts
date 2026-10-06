import { fileURLToPath } from "node:url";
import { readLaunchApproval } from "./launch-config.ts";
import { createBackup, restoreBackup } from "./preview-backup.ts";
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = readLaunchApproval(process.argv[3]);
  if (process.argv[2] === "backup") {
    const result = createBackup(
      a.host,
      {
        web: "/var/lib/camel-bots-web",
        runner: "/var/lib/camel-bots-runner",
        source: "/var/lib/camel-bots-source",
        maintenance: "/var/lib/camel-bots-maintenance",
        enrollmentSlots: a.enrollment.slots,
        sourceBinding: JSON.stringify([a.source.bucket, a.source.prefix]),
      },
      process.argv[4],
    );
    console.log(
      `Private closed-store launch backup created: ${result.files} files`,
    );
  } else if (process.argv[2] === "restore") {
    restoreBackup(a.host, process.argv[4], process.argv[5], {
      enrollmentSlots: a.enrollment.slots,
      requireSource: true,
      sourceBinding: JSON.stringify([a.source.bucket, a.source.prefix]),
    });
    console.log(
      "Restored clone is fenced; reconcile model reservations, S3 quota identity and Discord admissions before activation",
    );
  } else throw Error("Use backup or restore with current launch approval");
}
