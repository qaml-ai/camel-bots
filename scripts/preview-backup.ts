import {
  type HostApproval,
  allowanceWithinHost,
  allowanceExpired,
} from "./host-config.ts";
import { createHash, randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { execFileSync } from "node:child_process";
import {
  lstatSync,
  existsSync,
  readdirSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  copyFileSync,
  chmodSync,
  renameSync,
  rmSync,
  realpathSync,
  openSync,
  fsyncSync,
  closeSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { engine } from "../server/engine.ts";
import { tenantScope, readApproval } from "./preview-config.ts";
import { checkStorage } from "../runner/storage.ts";
import { EnrollmentRecord } from "../runner/broker.ts";

const entry = z
  .object({
    path: z.string().max(500),
    bytes: z
      .number()
      .int()
      .min(0)
      .max(256 * 1024 * 1024),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
const Manifest = z
  .object({
    schemaVersion: z.literal(1),
    previewId: z.string().uuid(),
    createdAt: z.string().datetime(),
    engine: z
      .object({
        runtime: z.literal(engine.runtime),
        compatibilityDate: z.literal(engine.compatibilityDate),
        contract: z.literal(engine.contract),
      })
      .strict(),
    scopes: z
      .array(
        z
          .object({
            owner: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
            bot: z.string().uuid(),
            namespace: z.string().regex(/^[a-f0-9]{64}$/),
            object: z.literal("primary-v1"),
          })
          .strict(),
      )
      .max(10),
    source: z.boolean().optional(),
    enrollments: z.array(EnrollmentRecord).max(10).optional(),
    files: z.array(entry).min(1).max(4096),
  })
  .strict();
type Roots = {
  web: string;
  runner: string;
  maintenance: string;
  source?: string;
  enrollmentSlots?: 10;
  sourceBinding?: string;
};
function durable(path: string) {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
export function assertServicesStopped(source = false) {
  if (process.platform !== "linux" || process.getuid?.() !== 0)
    throw Error("Approved Linux root backup operator required");
  for (const name of source ? ["web", "runner", "source"] : ["web", "runner"]) {
    const state = execFileSync(
      "systemctl",
      [
        "show",
        "--property=ActiveState",
        "--value",
        `camel-bots-${name}.service`,
      ],
      { encoding: "utf8", timeout: 5000 },
    ).trim();
    if (state !== "inactive")
      throw Error("Both services must be stopped before a consistent backup");
  }
  if (
    execFileSync(
      "docker",
      [
        "--host",
        "unix:///var/run/docker.sock",
        "ps",
        "-aq",
        "--filter",
        "label=camel-bots.sandbox=true",
      ],
      { encoding: "utf8", timeout: 5000 },
    ).trim()
  )
    throw Error("Sandbox containers must be absent before backup");
}
function safeDirectory(path: string) {
  const s = lstatSync(path);
  if (!s.isDirectory() || realpathSync(path) !== resolve(path))
    throw Error("Private real directory required");
}
function relativeFile(path: string) {
  if (
    !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/.test(path) ||
    path.split("/").some((x) => x === "." || x === "..")
  )
    throw Error("Invalid archive path");
  if (
    !/^web\/control\.sqlite(?:-wal|-shm)?$/.test(path) &&
    !/^source\/objects\.sqlite(?:-wal|-shm)?$/.test(path) &&
    !/^runner\/(?:registry|[a-f0-9]{64})\.sqlite(?:-wal|-shm)?$/.test(path) &&
    path !== "runner/.runner-owner.sqlite" &&
    !/^runner\/tenants\/[a-f0-9]{64}\//.test(path) &&
    !/^runner\/slots\/slot-[0-9]\/(?:\.tenant-scope|tenant\/.+)$/.test(path)
  )
    throw Error("Archive file outside approved data scope");
}
function enrollmentRecords(runner: string, a: HostApproval, slots?: 10) {
  const db = new DatabaseSync(join(runner, "registry.sqlite"), {
    readOnly: true,
  });
  try {
    const present = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='enrollments'",
      )
      .get();
    const rows = present
      ? (db
          .prepare("SELECT scope,slot,json FROM enrollments ORDER BY slot")
          .all() as { scope: string; slot: number; json: string }[])
      : [];
    if (rows.length && slots !== 10)
      throw Error("Public enrollment data needs approved slot policy");
    if (rows.length + a.tenants.length > 10)
      throw Error("Invalid enrollment capacity");
    const scopes = new Set(a.tenants.map((t) => tenantScope(t.owner, t.bot))),
      used = new Set<number>(),
      channels = new Set<string>();
    const hasTombstones = Boolean(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE type='table' AND name='bot_tombstones'",
        )
        .get(),
    );
    return rows.map((row) => {
      const r = EnrollmentRecord.parse(JSON.parse(row.json)),
        key = tenantScope(r.allowance.owner, r.allowance.bot);
      if (
        row.scope !== key ||
        row.slot !== r.slot ||
        scopes.has(key) ||
        used.has(r.slot) ||
        !/^discord-[a-f0-9]{64}$/.test(r.allowance.owner) ||
        !allowanceWithinHost(r.allowance, a) ||
        r.allowance.channelIds.length !== 1
      )
        throw Error("Invalid enrollment archive identity");
      scopes.add(key);
      used.add(r.slot);
      const channel = r.allowance.guildId + ":" + r.allowance.channelIds[0];
      const archived =
        hasTombstones &&
        Boolean(
          db.prepare("SELECT 1 FROM bot_tombstones WHERE scope=?").get(key),
        );
      if (!archived && channels.has(channel))
        throw Error("Conflicting enrollment archive route");
      if (!archived) channels.add(channel);
      return r;
    });
  } finally {
    db.close();
  }
}
function archiveScopes(
  a: HostApproval,
  records: z.infer<typeof EnrollmentRecord>[],
) {
  return [
    ...a.tenants,
    ...records.map((r) => ({ owner: r.allowance.owner, bot: r.allowance.bot })),
  ].map((t) => ({
    ...t,
    namespace: tenantScope(t.owner, t.bot),
    object: "primary-v1",
  }));
}
function verifySourceBinding(source: string, expected?: string) {
  if (!expected) return;
  const db = new DatabaseSync(join(source, "objects.sqlite"), {
    readOnly: true,
  });
  try {
    const row = db.prepare("SELECT binding FROM identity").get() as
      { binding: string } | undefined;
    if (row?.binding !== expected)
      throw Error("Publisher restore namespace differs from launch");
  } finally {
    db.close();
  }
}
function inspectFile(base: string, path: string) {
  relativeFile(path);
  const full = join(base, path),
    s = lstatSync(full);
  if (!s.isFile() || s.nlink !== 1 || s.size > 256 * 1024 * 1024)
    throw Error("Invalid private backup file");
  const value = readFileSync(full);
  return {
    path,
    bytes: value.length,
    sha256: createHash("sha256").update(value).digest("hex"),
  };
}
function integrity(base: string, files: z.infer<typeof entry>[]) {
  // Check every SQLite database, including workerd's metadata databases. A
  // metadata file is not assumed to contain the generated bot's counter table.
  for (const file of files.filter((f) => f.path.endsWith(".sqlite"))) {
    const db = new DatabaseSync(join(base, file.path), { readOnly: true });
    try {
      const rows = db.prepare("PRAGMA quick_check").all();
      if (rows.length !== 1 || Object.values(rows[0])[0] !== "ok")
        throw Error("SQLite backup integrity failed");
    } finally {
      db.close();
    }
  }
}
export function createBackup(
  a: HostApproval,
  roots: Roots,
  destination: string,
  stopped: () => void = assertServicesStopped,
) {
  if (roots.source && stopped === assertServicesStopped)
    stopped = () => assertServicesStopped(true);
  stopped();
  for (const p of [
    roots.web,
    roots.runner,
    roots.maintenance,
    dirname(destination),
    ...(roots.source ? [roots.source] : []),
  ])
    safeDirectory(p);
  if (
    !existsSync(join(roots.maintenance, ".maintenance")) ||
    existsSync(join(roots.runner, ".owner"))
  )
    throw Error("Maintenance fence and clean single-owner shutdown required");
  if (existsSync(destination)) throw Error("Backup destination must be new");
  if (roots.source && existsSync(join(roots.source, ".owner")))
    throw Error("Source publisher must have clean single-owner shutdown");
  const all: string[] = [];
  if (roots.source) {
    for (const name of readdirSync(roots.source)) {
      if (!/^objects\.sqlite(?:-wal|-shm)?$/.test(name))
        throw Error("Unexpected publisher data; preserve and review");
      all.push("source/" + name);
    }
    if (!all.includes("source/objects.sqlite"))
      throw Error("Source quota ledger required");
    verifySourceBinding(roots.source, roots.sourceBinding);
  }
  const sourceRoot = (path: string) =>
    path.startsWith("web/")
      ? roots.web
      : path.startsWith("source/")
        ? roots.source!
        : roots.runner;
  for (const name of readdirSync(roots.web))
    if (/^control\.sqlite(?:-wal|-shm)?$/.test(name)) all.push("web/" + name);
  if (!all.includes("web/control.sqlite"))
    throw Error("Control database required");
  const enrollments = enrollmentRecords(roots.runner, a, roots.enrollmentSlots);
  const approved = new Set(
    archiveScopes(a, enrollments).map((t) => t.namespace),
  );
  for (const name of readdirSync(roots.runner)) {
    if (
      /^(?:registry|[a-f0-9]{64})\.sqlite(?:-wal|-shm)?$/.test(name) ||
      name === ".runner-owner.sqlite"
    ) {
      const scope = name.match(/^([a-f0-9]{64})\./)?.[1];
      if (scope && !approved.has(scope))
        throw Error("Foreign broker data needs separate approval");
      all.push("runner/" + name);
    } else if (
      ![
        "tenants",
        "rehearsals",
        ...(roots.enrollmentSlots ? ["slots"] : []),
      ].includes(name)
    )
      throw Error("Unexpected runner data; preserve and review");
  }
  if (roots.enrollmentSlots) {
    const base = join(roots.runner, "slots");
    safeDirectory(base);
    if (readdirSync(base).some((n) => !/^slot-[0-9]$/.test(n)))
      throw Error("Unexpected tenant slot data");
    for (let slot = 0; slot < roots.enrollmentSlots; slot++) {
      const root = join(base, `slot-${slot}`),
        r = enrollments.find((r) => r.slot === slot);
      safeDirectory(root);
      checkStorage(root);
      if (!r) {
        if (readdirSync(root).length)
          throw Error("Unassigned tenant slot contains data");
        continue;
      }
      const marker = join(root, ".tenant-scope"),
        key = tenantScope(r.allowance.owner, r.allowance.bot);
      if (
        existsSync(marker) &&
        (!lstatSync(marker).isFile() || readFileSync(marker, "utf8") !== key)
      )
        throw Error("Tenant slot marker differs from enrollment");
      if (
        r.state === "ready" &&
        (!existsSync(marker) || !existsSync(join(root, "tenant")))
      )
        throw Error("Ready tenant slot data missing");
      for (const name of readdirSync(root, { recursive: true })) {
        const path = join(root, String(name)),
          s = lstatSync(path);
        if (s.isFile()) all.push(`runner/slots/slot-${slot}/` + String(name));
        else if (
          s.isDirectory() &&
          String(name) !== "tenant" &&
          !String(name).startsWith("tenant/")
        )
          throw Error("Unexpected tenant slot directory");
      }
    }
  }
  const tenantRoot = join(roots.runner, "tenants");
  if (existsSync(tenantRoot)) {
    safeDirectory(tenantRoot);
    for (const scope of readdirSync(tenantRoot)) {
      if (!approved.has(scope))
        throw Error("Foreign tenant data needs separate approval");
      const directory = join(tenantRoot, scope);
      checkStorage(directory);
      for (const name of readdirSync(directory, { recursive: true })) {
        const path = join(directory, String(name)),
          s = lstatSync(path);
        if (s.isFile())
          all.push("runner/tenants/" + scope + "/" + String(name));
      }
    }
  }
  if (!all.includes("runner/registry.sqlite"))
    throw Error("Broker registry required");
  all.sort();
  if (all.length > 4096) throw Error("Backup entry limit reached");
  const scratch = destination + ".partial-" + randomUUID();
  mkdirSync(scratch, { mode: 0o700 });
  try {
    const before = all.map((path) => {
      const root = sourceRoot(path),
        relative = path.slice(path.indexOf("/") + 1),
        s = lstatSync(join(root, relative));
      if (!s.isFile() || s.nlink !== 1 || s.size > 256 * 1024 * 1024)
        throw Error("Invalid backup source");
      relativeFile(path);
      const value = readFileSync(join(root, relative));
      return {
        path,
        bytes: value.length,
        sha256: createHash("sha256").update(value).digest("hex"),
      };
    });
    if (before.reduce((n, f) => n + f.bytes, 0) > 512 * 1024 * 1024)
      throw Error("Backup byte limit reached");
    for (const f of before) {
      const source = join(
          sourceRoot(f.path),
          f.path.slice(f.path.indexOf("/") + 1),
        ),
        target = join(scratch, f.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(source, target);
      chmodSync(target, 0o600);
      durable(target);
    }
    stopped();
    if (
      existsSync(join(roots.runner, ".owner")) ||
      (roots.source && existsSync(join(roots.source, ".owner"))) ||
      !existsSync(join(roots.maintenance, ".maintenance"))
    )
      throw Error("Backup ownership changed");
    for (const f of before) {
      const source = join(
        sourceRoot(f.path),
        f.path.slice(f.path.indexOf("/") + 1),
      );
      if (
        createHash("sha256").update(readFileSync(source)).digest("hex") !==
          f.sha256 ||
        inspectFile(scratch, f.path).sha256 !== f.sha256
      )
        throw Error("Backup changed during copy");
    }
    integrity(scratch, before);
    const files = before.map((f) => inspectFile(scratch, f.path));
    const manifest = Manifest.parse({
      schemaVersion: 1,
      previewId: a.previewId,
      createdAt: new Date().toISOString(),
      engine,
      scopes: archiveScopes(a, enrollments),
      ...(roots.enrollmentSlots ? { enrollments } : {}),
      ...(roots.source ? { source: true } : {}),
      files,
    });
    writeFileSync(
      join(scratch, "manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      { mode: 0o600 },
    );
    durable(join(scratch, "manifest.json"));
    durable(scratch);
    renameSync(scratch, destination);
    durable(dirname(destination));
    return {
      files: files.length,
      bytes: files.reduce((n, f) => n + f.bytes, 0),
    };
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}
export function restoreBackup(
  a: HostApproval,
  archive: string,
  destination: string,
  options: {
    enrollmentSlots?: 10;
    requireSource?: boolean;
    sourceBinding?: string;
  } = {},
) {
  safeDirectory(archive);
  safeDirectory(dirname(destination));
  if (existsSync(destination))
    throw Error(
      "Restore destination must be new; existing data is never overwritten",
    );
  const metadata = lstatSync(join(archive, "manifest.json"));
  if (!metadata.isFile() || metadata.size > 2 * 1024 * 1024)
    throw Error("Invalid backup manifest");
  const manifest = Manifest.parse(
    JSON.parse(readFileSync(join(archive, "manifest.json"), "utf8")),
  );
  if (
    manifest.previewId !== a.previewId ||
    JSON.stringify(manifest.scopes) !==
      JSON.stringify(archiveScopes(a, manifest.enrollments || [])) ||
    (Boolean(manifest.enrollments) && options.enrollmentSlots !== 10) ||
    (options.requireSource && !manifest.source)
  )
    throw Error("Restore identity binding mismatch");
  if (
    new Set(manifest.files.map((f) => f.path)).size !== manifest.files.length ||
    manifest.files.reduce((n, f) => n + f.bytes, 0) > 512 * 1024 * 1024
  )
    throw Error("Invalid backup limits");
  if (
    Boolean(manifest.source) !==
      manifest.files.some((f) => f.path.startsWith("source/")) ||
    (manifest.source &&
      !manifest.files.some((f) => f.path === "source/objects.sqlite"))
  )
    throw Error("Source quota restore manifest mismatch");
  for (const f of manifest.files) {
    const slot = f.path.match(/^runner\/slots\/slot-([0-9])\//)?.[1];
    if (
      slot !== undefined &&
      !manifest.enrollments?.some((r) => r.slot === Number(slot))
    )
      throw Error("Archive slot outside enrollment identity");
    const scope = f.path.match(
      /^runner\/(?:tenants\/)?([a-f0-9]{64})(?:\/|\.sqlite)/,
    )?.[1];
    if (scope && !manifest.scopes.some((t) => t.namespace === scope))
      throw Error("Archive file outside tenant identity");
    const actual = inspectFile(archive, f.path);
    // Ancestors as well as leaf files must be real directories, not symlinks.
    safeDirectory(dirname(join(archive, f.path)));
    if (actual.sha256 !== f.sha256 || actual.bytes !== f.bytes)
      throw Error("Backup hash mismatch");
  }
  if (
    JSON.stringify(
      enrollmentRecords(join(archive, "runner"), a, options.enrollmentSlots),
    ) !== JSON.stringify(manifest.enrollments || [])
  )
    throw Error("Enrollment registry differs from archive");
  if (manifest.source)
    verifySourceBinding(join(archive, "source"), options.sourceBinding);
  for (const r of manifest.enrollments || []) {
    const marker = `runner/slots/slot-${r.slot}/.tenant-scope`;
    if (
      r.state === "ready" &&
      (!manifest.files.some((f) => f.path === marker) ||
        readFileSync(join(archive, marker), "utf8") !==
          tenantScope(r.allowance.owner, r.allowance.bot))
    )
      throw Error("Restored enrollment marker missing or invalid");
  }
  const scratch = destination + ".partial-" + randomUUID();
  mkdirSync(scratch, { mode: 0o700 });
  try {
    for (const f of manifest.files) {
      const target = join(scratch, f.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      copyFileSync(join(archive, f.path), target);
      chmodSync(target, 0o600);
      durable(target);
      if (inspectFile(scratch, f.path).sha256 !== f.sha256)
        throw Error("Restore changed during copy");
    }
    integrity(scratch, manifest.files);
    if (options.enrollmentSlots)
      for (let slot = 0; slot < options.enrollmentSlots; slot++)
        mkdirSync(join(scratch, "runner", "slots", `slot-${slot}`), {
          recursive: true,
          mode: 0o700,
        });
    for (const r of manifest.enrollments || [])
      if (r.state === "ready")
        mkdirSync(
          join(scratch, "runner", "slots", `slot-${r.slot}`, "tenant"),
          { recursive: true, mode: 0o700 },
        );
    for (const sub of manifest.source
      ? ["web", "runner", "source"]
      : ["web", "runner"])
      writeFileSync(
        join(scratch, sub, ".restore-pending"),
        "Admission disabled: reconcile old owner, release, receipts and outbox before activation.\n",
        { mode: 0o600 },
      );
    writeFileSync(
      join(scratch, "restore-manifest.json"),
      JSON.stringify(manifest, null, 2) + "\n",
      { mode: 0o600 },
    );
    durable(join(scratch, "restore-manifest.json"));
    durable(scratch);
    renameSync(scratch, destination);
    durable(dirname(destination));
  } catch (error) {
    rmSync(scratch, { recursive: true, force: true });
    throw error;
  }
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const a = readApproval(process.argv[3]);
  if (process.argv[2] === "backup") {
    const result = createBackup(
      a,
      {
        web: "/var/lib/camel-bots-web",
        runner: "/var/lib/camel-bots-runner",
        maintenance: "/var/lib/camel-bots-maintenance",
      },
      process.argv[4],
    );
    console.log(
      `Private consistent backup created: ${result.files} files, ${result.bytes} bytes`,
    );
  } else if (process.argv[2] === "restore") {
    restoreBackup(a, process.argv[4], process.argv[5]);
    console.log(
      "Restored to a new private directory; admission remains fenced",
    );
  } else throw Error("Use backup or restore with an exact private approval");
}
