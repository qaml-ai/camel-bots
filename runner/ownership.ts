import { DatabaseSync } from "node:sqlite";
import {
  constants,
  openSync,
  closeSync,
  lstatSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
} from "node:fs";
import { join } from "node:path";

const protocol = "camel-bots-local-sqlite-owner-v1\n";

// This is a single-host OS/SQLite lock, not a timed lease. Never unlink the
// SQLite file: a replacement inode would let two processes own the same data.
export class RunnerOwnership {
  private db: DatabaseSync;
  private marker: string;
  private released = false;
  constructor(directory: string) {
    const path = join(directory, ".runner-owner.sqlite");
    this.marker = join(directory, ".owner");
    const fd = openSync(
      path,
      constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
      0o600,
    );
    closeSync(fd);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0)
      throw Error("Private stable runner ownership file required");
    this.db = new DatabaseSync(path);
    let marked = false;
    try {
      this.db.exec(
        "PRAGMA busy_timeout=0; PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; BEGIN EXCLUSIVE",
      );
      if (existsSync(this.marker)) {
        const format = join(this.marker, "protocol");
        if (
          !lstatSync(this.marker).isDirectory() ||
          readdirSync(this.marker).length !== 1 ||
          !existsSync(format) ||
          !lstatSync(format).isFile() ||
          lstatSync(format).nlink !== 1 ||
          lstatSync(format).size !== Buffer.byteLength(protocol) ||
          readFileSync(format, "utf8") !== protocol
        )
          throw Error("Legacy or unknown runner owner requires reconciliation");
      } else {
        mkdirSync(this.marker, { mode: 0o700 });
        marked = true;
        writeFileSync(join(this.marker, "protocol"), protocol, {
          mode: 0o600,
          flag: "wx",
        });
      }
    } catch (error) {
      if (marked) rmSync(this.marker, { recursive: true });
      this.db.close();
      if ((error as { code?: string }).code === "ERR_SQLITE_ERROR")
        throw Object.assign(
          Error("Runner owner unavailable (EEXIST); reconcile persistence"),
          { cause: error },
        );
      throw error;
    }
  }
  close() {
    if (this.released) return;
    // Remove the compatibility/backup marker while still holding the lock.
    rmSync(this.marker, { recursive: true });
    this.db.close();
    this.released = true;
  }
}
