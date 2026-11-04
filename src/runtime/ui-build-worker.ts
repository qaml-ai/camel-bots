import { BundleError } from "./build.ts";
import type { UiBuildJob, UiBuildResponse } from "./ui-build.ts";
import { compileBotUi } from "./ui-compile.ts";

process.once("message", async (job: UiBuildJob) => {
  let response: UiBuildResponse;
  try { response = { artifact: await compileBotUi(job.sources, job.manifest, job.appOrigin) }; }
  catch (error) {
    response = { error: error instanceof BundleError
      ? { message: error.message.split(":\n")[0]!, problems: error.problems }
      : { message: "The bot UI does not build", problems: [{ message: (error as Error).message }] } };
  }
  process.send?.(response, () => process.disconnect());
});
process.on("disconnect", () => process.exit(0));
