// Apply the pending Postgres migrations (src/db.ts `migrate`) and exit: what a Node boot does first, as a step of its
// own for the Workers deploy (.github/workflows/deploy.yml), which runs no Node process and whose Worker has no
// node:fs to read `migrations/` with.
//
//   DATABASE_URL=postgres://… npm run migrate
//
// DATABASE_URL (and DATABASE_HOST, as the node takes them). One transaction under the migrations' advisory lock, so a
// node booting at the same time waits rather than racing; nothing pending exits 0 having changed nothing; a failed
// statement rolls everything back and exits 1 (the deploy stops before any worker ships). The pool is the node's
// (createPool: a 30 s statement limit, as every migration has always run under).
import { createPool, databaseUrl, migrate } from "../src/db.ts";

const url = process.env.DATABASE_URL;
if (!url) {
  console.error("Set DATABASE_URL (the production PlanetScale URL in a deploy; the local Postgres when iterating).");
  process.exit(1);
}

const db = createPool(databaseUrl(url, process.env.DATABASE_HOST), { max: 1 });
try {
  const applied = await migrate(db);
  if (applied.length === 0) console.log("No pending migrations.");
  else console.log(`Applied ${applied.length} migration${applied.length === 1 ? "" : "s"}:\n${applied.map((name) => `  ${name}`).join("\n")}`);
} catch (error) {
  // The message names the statement or file, never the URL.
  console.error(`Migration failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
} finally {
  await db.end();
}
