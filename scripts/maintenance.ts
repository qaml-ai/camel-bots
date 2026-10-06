import { existsSync } from "node:fs";
import { join } from "node:path";
export function assertNoMaintenance(directory?: string) {
  if (
    directory &&
    (existsSync(join(directory, ".maintenance")) ||
      existsSync(join(directory, ".restore-pending")))
  )
    throw Error(
      "Storage is fenced for maintenance or restore; operator reconciliation required",
    );
}
