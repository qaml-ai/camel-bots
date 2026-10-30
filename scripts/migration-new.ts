import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { MIGRATIONS } from "../src/db.ts";

/** Create, never overwrite, a migration named with the current UTC minute. */
export function createMigration(name: string, directory = MIGRATIONS, now = new Date()): string {
  if (!/^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(name)) {
    throw new Error("Migration name must use lowercase letters, digits and underscores (for example, add_bot_labels)");
  }
  const timestamp = now.toISOString().slice(0, 16).replace(/[-T:]/g, "");
  const path = join(directory, `${timestamp}_${name}.sql`);
  writeFileSync(path, "", { flag: "wx" });
  return path;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length !== 3) throw new Error("Usage: npm run migration:new -- name");
    console.log(createMigration(process.argv[2]));
  } catch (error) {
    console.error((error as Error).message);
    process.exitCode = 1;
  }
}
