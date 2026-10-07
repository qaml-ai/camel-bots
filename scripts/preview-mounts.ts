import {
  type HostApproval,
  allowanceWithinHost,
  allowanceExpired,
} from "./host-config.ts";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  existsSync,
  mkdirSync,
  readdirSync,
  statfsSync,
  realpathSync,
  rmdirSync,
  writeFileSync,
  readFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { mountPlan, readApproval } from "./preview-config.ts";
export type MountCommand = (program: string, args: string[]) => string;
const invoke: MountCommand = (program, args) => {
  try {
    return execFileSync(program, args, {
      encoding: "utf8",
      timeout: 10000,
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: "/usr/sbin:/usr/bin:/sbin:/bin" },
    });
  } catch (error) {
    if (program === "findmnt" && (error as any).status === 1) return "";
    throw error;
  }
};
function privateDirectory(path: string, additionalUid = 0) {
  if (existsSync(path)) {
    const s = lstatSync(path);
    if (
      !s.isDirectory() ||
      ![0, additionalUid].includes(s.uid) ||
      (s.mode & 0o022) !== 0 ||
      realpathSync(path) !== path
    )
      throw Error("Unsafe mount ancestor");
  } else {
    privateDirectory(dirname(path), additionalUid);
    mkdirSync(path, { mode: 0o700 });
  }
}
// Root-operated local disk preparation only, after exact host/approval checks.
// Existing images are never reformatted; a populated unmounted target is denied.
export function prepareMounts(
  a: HostApproval,
  command: MountCommand = invoke,
  extra: ReturnType<typeof mountPlan> = [],
) {
  if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw Error("Approved Linux root mount installer required");
  for (const m of [...mountPlan(a), ...extra]) {
    const uid = Number(command("id", ["-u", m.user]).trim());
    if (!Number.isSafeInteger(uid) || uid <= 0)
      throw Error("Unprivileged mount owner required");
    privateDirectory(dirname(m.image));
    const mounted = command("findmnt", [
      "--json",
      "--mountpoint",
      m.target,
      "--output",
      "SOURCE,TARGET,OPTIONS",
    ]).trim();
    let source: string | undefined;
    if (mounted) source = JSON.parse(mounted).filesystems?.[0]?.source;
    if (!source) {
      privateDirectory(dirname(m.target), uid);
      if (existsSync(m.target)) {
        const s = lstatSync(m.target);
        if (
          !s.isDirectory() ||
          realpathSync(m.target) !== m.target ||
          readdirSync(m.target).length
        )
          throw Error(
            "Existing storage needs non-destructive migration review",
          );
      } else mkdirSync(m.target, { mode: 0o700 });
      if (!existsSync(m.image)) {
        command("install", ["-m", "0600", "/dev/null", m.image]);
        command("truncate", ["--size", String(m.bytes), m.image]);
        command("mkfs.ext4", [
          "-q",
          "-F",
          "-O",
          "^has_journal",
          "-N",
          String(m.inodes),
          m.image,
        ]);
      }
      const s = lstatSync(m.image);
      if (
        !s.isFile() ||
        s.uid !== 0 ||
        s.size !== m.bytes ||
        (s.mode & 0o777) !== 0o600
      )
        throw Error(
          "Unexpected existing storage image; preserve and reconcile",
        );
      command("mount", ["-o", "loop,nodev,nosuid,noexec", m.image, m.target]);
      const info = JSON.parse(
        command("findmnt", [
          "--json",
          "--mountpoint",
          m.target,
          "--output",
          "SOURCE,TARGET,OPTIONS",
        ]),
      );
      source = info.filesystems?.[0]?.source;
    }
    const loops = JSON.parse(
      command("losetup", ["--json", "--list", "--output", "NAME,BACK-FILE"]),
    ).loopdevices;
    if (
      !loops?.some((l: any) => l.name === source && l["back-file"] === m.image)
    )
      throw Error("Foreign mounted filesystem; preserve and reconcile");
    const info = JSON.parse(
      command("findmnt", [
        "--json",
        "--mountpoint",
        m.target,
        "--output",
        "SOURCE,TARGET,OPTIONS",
      ]),
    ).filesystems?.[0];
    if (
      !["nodev", "nosuid", "noexec"].every((o) =>
        info?.options?.split(",").includes(o),
      )
    )
      throw Error("Missing mount restrictions");
    const s = statfsSync(m.target, { bigint: true });
    if (
      s.type !== 0xef53n ||
      s.bsize * s.blocks > BigInt(m.bytes) ||
      s.files <= 0n ||
      s.files > BigInt(m.inodes)
    )
      throw Error("Kernel storage boundary verification failed");
    command("chown", [m.user + ":camel-control", m.target]);
    command("chmod", ["0700", m.target]);
    const lost = join(m.target, "lost+found");
    if (existsSync(lost)) {
      if (!lstatSync(lost).isDirectory() || readdirSync(lost).length)
        throw Error("Recovered filesystem data needs operator review");
      rmdirSync(lost);
    }
    const unit = command("systemd-escape", [
      "--path",
      "--suffix=mount",
      m.target,
    ]).trim();
    if (!/^[A-Za-z0-9_\\.-]+\.mount$/.test(unit))
      throw Error("Invalid mount unit name");
    const content = mountUnit(m),
      path = join("/etc/systemd/system", unit);
    if (
      existsSync(path) &&
      (!lstatSync(path).isFile() || readFileSync(path, "utf8") !== content)
    )
      throw Error("Existing mount unit differs; preserve and reconcile");
    writeFileSync(path, content, { mode: 0o644 });
  }
}
export function mountUnit(m: ReturnType<typeof mountPlan>[number]) {
  return `[Unit]\nDescription=Bounded private Camel Bots ${m.name} storage\nBefore=camel-bots-web.service camel-bots-runner.service\n[Mount]\nWhat=${m.image}\nWhere=${m.target}\nType=ext4\nOptions=loop,nodev,nosuid,noexec\nTimeoutSec=10\n[Install]\nWantedBy=multi-user.target\n`;
}
if (process.argv[1] === fileURLToPath(import.meta.url))
  prepareMounts(readApproval(process.argv[2]));
