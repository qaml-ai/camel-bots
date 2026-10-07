import {
  readLaunchApproval,
  currentLaunchApproval,
} from "../scripts/launch-config.ts";
import { assertNoMaintenance } from "../scripts/maintenance.ts";
import { S3ObjectStore } from "./source-s3.ts";
import {
  SourceObjectQuota,
  listenSourceObjects,
  journaledSourceObjects,
} from "./source-objects.ts";
assertNoMaintenance(process.env.MAINTENANCE_DIRECTORY);
if (
  process.env.PRODUCT_MODE !== "launch" ||
  process.env.AWS_ACCESS_KEY_ID ||
  process.env.AWS_SECRET_ACCESS_KEY ||
  process.env.AWS_SESSION_TOKEN ||
  process.env.AWS_PROFILE ||
  process.env.AWS_SHARED_CREDENTIALS_FILE ||
  process.env.CAMELAI_API_KEY ||
  process.env.DISCORD_TOKEN ||
  process.env.DISCORD_OAUTH_CLIENT_SECRET
)
  throw Error(
    "Isolated source publisher requires approved instance identity and no application secrets",
  );
const a = readLaunchApproval(process.env.APP_LAUNCH_APPROVAL || "");
const objects = new S3ObjectStore(a.source.bucket, a.source.prefix, {
  region: a.source.region,
  maxAttempts: 1,
});
const quota = new SourceObjectQuota(
  "/var/lib/camel-bots-source",
  a.source,
  JSON.stringify([a.source.bucket, a.source.prefix]),
);
const journaled = journaledSourceObjects(objects, quota);
const server = await listenSourceObjects(
  {
    get(key) {
      currentLaunchApproval(a);
      return journaled.get(key);
    },
    putIfAbsent(key, bytes) {
      currentLaunchApproval(a);
      return objects.putIfAbsent(key, bytes);
    },
  },
  quota,
  a.source.socket,
);
console.log("Private source publisher ready; approved bucket prefix only");
let closing = false;
for (const signal of ["SIGTERM", "SIGINT"])
  process.on(signal, () => {
    if (closing) return;
    closing = true;
    server.close(() => {
      quota.close();
      objects.close();
      process.exit(0);
    });
  });
