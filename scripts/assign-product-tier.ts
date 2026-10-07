// Operator-only tooling, never registered as an app, MCP or WebMCP capability.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { Store } from "../server/store.ts";
import {
  TesterAssignmentApproval,
  applyTesterAssignment,
} from "../server/product-quotas.ts";

const [mode, approvalPath] = process.argv.slice(2);
if (
  process.platform !== "linux" ||
  process.getuid?.() !== 0 ||
  !["inspect", "apply"].includes(mode)
)
  throw Error(
    "Run this operator command as root on the approved Linux host; inspect or apply only",
  );
if (
  !approvalPath ||
  dirname(approvalPath) !== "/etc/camel-bots" ||
  !/^tester-quota-approval(?:-[a-zA-Z0-9-]+)?\.json$/.test(
    basename(approvalPath),
  )
)
  throw Error("A separate private tester quota approval file is required");
const file = lstatSync(approvalPath),
  parent = lstatSync(dirname(approvalPath));
if (
  !file.isFile() ||
  file.uid !== 0 ||
  (file.mode & 0o7777) !== 0o600 ||
  file.size > 16384 ||
  parent.uid !== 0 ||
  (parent.mode & 0o022) !== 0 ||
  realpathSync(approvalPath) !== approvalPath
)
  throw Error("Tester approval must be an operator-owned private regular file");
const approval = TesterAssignmentApproval.parse(
  JSON.parse(readFileSync(approvalPath, "utf8")),
);
const path = "/var/lib/camel-bots-web/control.sqlite";
const info = lstatSync(path),
  expectedUID = Number(
    execFileSync("id", ["-u", "camel-web"], { encoding: "utf8" }).trim(),
  );
if (
  !info.isFile() ||
  realpathSync(path) !== path ||
  info.uid !== expectedUID ||
  !expectedUID ||
  (info.mode & 0o077) !== 0
)
  throw Error("Exact private web database ownership required");
// Preserve WAL/SHM ownership by doing all database work as the web service UID.
// Only this already-reviewed operator process changes identity; no public action.
process.setgroups!([]);
process.setgid!(info.gid);
process.setuid!(info.uid);
const db = new DatabaseSync(path, { readOnly: true });
const account = Boolean(
  db.prepare("SELECT 1 FROM accounts WHERE owner=?").get(approval.owner),
);
const project = Boolean(
  db
    .prepare("SELECT 1 FROM bots WHERE id=? AND owner=?")
    .get(approval.projectId, approval.owner),
);
const exists = Boolean(
  db
    .prepare("SELECT 1 FROM sqlite_master WHERE name='quota_assignment_audit'")
    .get(),
);
const revision = exists
  ? Number(
      (
        db
          .prepare(
            "SELECT count(*) n FROM quota_assignment_audit WHERE owner=?",
          )
          .get(approval.owner) as { n: number }
      ).n,
    )
  : 0;
db.close();
if (!account || !project)
  throw Error("Verified account and owned project do not match approval");
if (mode === "inspect") {
  console.log(
    JSON.stringify({
      mode,
      owner: approval.owner,
      projectId: approval.projectId,
      revision,
      action: approval.action,
      expiresAt: approval.expiresAt,
      applied: false,
    }),
  );
} else {
  const store = new Store(path);
  try {
    console.log(JSON.stringify(applyTesterAssignment(store.db, approval)));
  } finally {
    store.close();
  }
}
