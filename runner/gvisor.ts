import { spawn, execFileSync } from "node:child_process";
import { join } from "node:path";
import { randomUUID, createHash } from "node:crypto";
import {
  existsSync,
  readFileSync,
  mkdtempSync,
  rmSync,
  lstatSync,
  type Stats,
} from "node:fs";
import {
  RuntimeEvent,
  parseRuntimeProposal,
  type RuntimeBotEvent,
} from "../server/domain.ts";

import { frame } from "./engine-local.ts";
import { engine, type Artifact } from "../server/engine.ts";

import { checkStorage, requireBoundedFilesystem } from "./storage.ts";
// Official20260928.0/x86_64 archive was verified by its pinned SHA512 at install.
// A CLI version probe needs /proc/sys even for --version. Verify its immutable
// binary instead, so the trusted service can retain ProcSubset=pid.
export const runscPin = Object.freeze({
  version: "20260928.0",
  arch: "x64",
  sha256: "88a87d5d6d06160d4c144f51f95ec6dd6fe0fc6b02697eb877876683c5b57a91",
});
export function pinnedRunscMetadata(
  info: Pick<Stats, "mode" | "uid" | "gid">,
  digest: string,
) {
  return (
    (info.mode & 0o170000) === 0o100000 &&
    info.uid === 0 &&
    info.gid === 0 &&
    (info.mode & 0o022) === 0 &&
    (info.mode & 0o6000) === 0 &&
    digest === runscPin.sha256
  );
}
export const limits = Object.freeze({
  memoryMiB: 128,
  cpu: 0.5,
  pids: 64,
  wallMs: 5000,
  outputBytes: 12000,
  concurrent: 4,
});
export interface Executor {
  readonly kind: "gvisor" | "test-only";
  image: string;
  cancel?(namespace: string): void;
  execute(
    artifact: Artifact,
    event: RuntimeBotEvent,
    directory: string,
    namespace: string,
    operation?: "event" | "migrate",
  ): Promise<unknown>;
}
const docker = ["--host", "unix:///var/run/docker.sock"];
const safeEnv = { PATH: "/usr/local/bin:/usr/bin:/bin" };
export function sandboxArgs(
  image: string,
  name: string,
  directory?: string,
  namespace?: string,
  temporary?: string,
) {
  if (!/^sha256:[a-f0-9]{64}$/.test(image))
    throw Error("Immutable local sandbox image required");
  return [
    ...docker,
    "run",
    "--name",
    name,
    "--label",
    "camel-bots.sandbox=true",
    "--runtime=runsc",
    "--pull=never",
    "-i",
    "--network=none",
    "--read-only",
    `--user=${process.getuid?.() || 65534}:${process.getgid?.() || 65534}`,
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=128m",
    "--memory-swap=128m",
    "--cpus=0.5",
    "--pids-limit=64",
    "--ulimit=nofile=64:64",
    "--ulimit=fsize=8388608:8388608",
    "--log-driver=none",
    // runsc ignores tmpfs nr_inodes. Runtime entry supplies a private host
    // directory on a verified kernel-bounded filesystem instead.
    ...(temporary ? ["--mount", `type=bind,src=${temporary},dst=/tmp`] : []),
    ...(directory ? ["--mount", `type=bind,src=${directory},dst=/data`] : []),
    image,
    ...(namespace
      ? ["/app/workerd", "/app/assets", "/tmp", "/data", namespace]
      : []),
  ];
}
export class GvisorExecutor implements Executor {
  readonly kind = "gvisor";
  private active = 0;
  private blocked = false;
  private cancellations = new Map<string, Set<() => void>>();
  cancel(namespace: string) {
    for (const cancel of this.cancellations.get(namespace) || []) cancel();
  }
  constructor(public image: string) {
    sandboxArgs(image, "validation");
  }
  preflight() {
    if (
      process.platform !== "linux" ||
      !existsSync("/sys/fs/cgroup/cgroup.controllers")
    )
      throw Error("Native Linux and cgroup v2 required; no fallback");
    if (!process.getuid?.())
      throw Error(
        "Runner must use an unprivileged service UID for private storage mounts",
      );
    const call = (args: string[]) =>
      execFileSync("docker", [...docker, ...args], {
        env: safeEnv,
        timeout: 5000,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    const info = JSON.parse(call(["info", "--format", "{{json .}}"]));
    const config = JSON.parse(readFileSync("/etc/docker/daemon.json", "utf8"));
    if (
      info.OSType !== "linux" ||
      !info.Runtimes?.runsc ||
      config.runtimes?.runsc?.path !== "/usr/bin/runsc" ||
      JSON.stringify(config.runtimes.runsc.runtimeArgs) !==
        JSON.stringify(["--platform=systrap"])
    )
      throw Error("Verified runsc systrap required; no fallback");
    const binary = "/usr/bin/runsc",
      metadata = lstatSync(binary);
    if (
      process.arch !== runscPin.arch ||
      !pinnedRunscMetadata(
        metadata,
        createHash("sha256").update(readFileSync(binary)).digest("hex"),
      )
    )
      throw Error(
        "Pinned root-owned runsc binary verification failed; no fallback",
      );
    const inspected = JSON.parse(call(["image", "inspect", this.image]))[0];
    if (
      inspected?.Id !== this.image ||
      inspected?.Config?.Labels?.["camel-bots.runtime-contract"] !==
        engine.contract
    )
      throw Error("Approved current-contract sandbox image is unavailable");
    // A crash may leave a container alive. Fail closed until operator reconciliation;
    // never adopt or remove containers from another runner process implicitly.
    if (call(["ps", "-aq", "--filter", "label=camel-bots.sandbox=true"]).trim())
      throw Error("Orphan sandbox requires operator cleanup");
  }
  async execute<E extends RuntimeBotEvent>(
    artifact: Artifact,
    event: E,
    directory: string,
    namespace: string,
    operation: "event" | "migrate" = "event",
  ) {
    RuntimeEvent.parse(event);
    if (
      !/^\/[A-Za-z0-9_./-]+$/.test(directory) ||
      !/^[a-f0-9]{64}$/.test(namespace)
    )
      throw Error("Invalid trusted storage scope");
    requireBoundedFilesystem(directory);
    checkStorage(directory);
    const input = frame(artifact, event, operation);
    if (this.blocked || this.active >= limits.concurrent)
      throw Error("Sandbox admission unavailable");
    this.active++;
    const name = "camel-bots-event-" + randomUUID();
    // Transient bridge/config/socket files share the bounded tenant filesystem.
    // The private subtree is removed only after verified container termination.
    let temporary: string | undefined;
    let cancellation: (() => void) | undefined;
    try {
      temporary = mkdtempSync(join(directory, ".runtime-tmp-"));
      requireBoundedFilesystem(temporary);
      const raw = await new Promise<string>((resolve, reject) => {
        const child = spawn(
          "docker",
          sandboxArgs(this.image, name, directory, namespace, temporary),
          {
            env: safeEnv,
            stdio: ["pipe", "pipe", "pipe"],
          },
        );
        let output = Buffer.alloc(0),
          stderr = 0,
          settled = false;
        const fail = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          child.kill("SIGKILL");
          reject(Error("Sandbox failed or exceeded limits"));
        };
        const timer = setTimeout(fail, limits.wallMs);
        cancellation = fail;
        const registered =
          this.cancellations.get(namespace) || new Set<() => void>();
        registered.add(fail);
        this.cancellations.set(namespace, registered);
        child.on("error", fail);
        child.stdin.on("error", fail);
        child.stdout.on("data", (data: Buffer) => {
          output = Buffer.concat([output, data]);
          if (output.length > limits.outputBytes) fail();
        });
        child.stderr.on("data", (data: Buffer) => {
          stderr += data.length;
          if (stderr > 32768) fail();
        });
        child.on("exit", (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          code === 0
            ? resolve(output.toString("utf8"))
            : reject(Error("Sandbox failed or exceeded limits"));
        });
        child.stdin.end(input);
      });
      checkStorage(directory);
      const proposal = parseRuntimeProposal(event, JSON.parse(raw));
      return proposal;
    } finally {
      // Killing an attach client does not kill its container. Always remove by our
      // unique name, then verify absence. Cleanup failure disables new work.
      try {
        execFileSync("docker", [...docker, "rm", "-f", name], {
          env: safeEnv,
          timeout: 5000,
          stdio: "ignore",
        });
        const remaining = execFileSync(
          "docker",
          [...docker, "ps", "-aq", "--filter", "name=^/" + name + "$"],
          { env: safeEnv, timeout: 5000, encoding: "utf8" },
        ).trim();
        if (remaining) throw Error("Sandbox remains");
        if (temporary) rmSync(temporary, { recursive: true, force: true });
      } catch {
        this.blocked = true;
        throw Error(
          "Sandbox cleanup uncertain; operator reconciliation required",
        );
      } finally {
        if (cancellation) {
          const registered = this.cancellations.get(namespace);
          registered?.delete(cancellation);
          if (!registered?.size) this.cancellations.delete(namespace);
        }
        this.active--;
      }
    }
  }
}
