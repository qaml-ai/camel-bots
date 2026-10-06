import { spawn, execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { Event, Proposal, type BotEvent } from "../server/domain.ts";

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
  execute(
    source: string,
    event: BotEvent,
    state: Record<string, unknown>,
  ): Promise<unknown>;
}
const docker = ["--host", "unix:///var/run/docker.sock"];
const safeEnv = { PATH: "/usr/local/bin:/usr/bin:/bin" };
export function sandboxArgs(image: string, name: string) {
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
    "--user=65534:65534",
    "--cap-drop=ALL",
    "--security-opt=no-new-privileges",
    "--memory=128m",
    "--memory-swap=128m",
    "--cpus=0.5",
    "--pids-limit=64",
    "--ulimit=nofile=64:64",
    "--log-driver=none",
    "--tmpfs=/tmp:rw,noexec,nosuid,size=8m",
    image,
  ];
}
export class GvisorExecutor implements Executor {
  readonly kind = "gvisor";
  private active = 0;
  private blocked = false;
  constructor(public image: string) {
    sandboxArgs(image, "validation");
  }
  preflight() {
    if (
      process.platform !== "linux" ||
      !existsSync("/sys/fs/cgroup/cgroup.controllers")
    )
      throw Error("Native Linux and cgroup v2 required; no fallback");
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
    const version = execFileSync("/usr/bin/runsc", ["--version"], {
      env: safeEnv,
      encoding: "utf8",
      timeout: 5000,
    });
    if (!version.includes("runsc version"))
      throw Error("runsc verification failed");
    if (
      JSON.parse(call(["image", "inspect", this.image]))[0]?.Id !== this.image
    )
      throw Error("Approved sandbox image is unavailable");
    // A crash may leave a container alive. Fail closed until operator reconciliation;
    // never adopt or remove containers from another runner process implicitly.
    if (call(["ps", "-aq", "--filter", "label=camel-bots.sandbox=true"]).trim())
      throw Error("Orphan sandbox requires operator cleanup");
  }
  async execute(
    source: string,
    event: BotEvent,
    state: Record<string, unknown>,
  ) {
    Event.parse(event);
    const input = JSON.stringify({ source, event, state });
    if (source.length > 16000 || Buffer.byteLength(input) > 32000)
      throw Error("Sandbox input limit");
    if (this.blocked || this.active >= limits.concurrent)
      throw Error("Sandbox admission unavailable");
    this.active++;
    const name = "camel-bots-event-" + randomUUID();
    try {
      const raw = await new Promise<string>((resolve, reject) => {
        const child = spawn("docker", sandboxArgs(this.image, name), {
          env: safeEnv,
          stdio: ["pipe", "pipe", "pipe"],
        });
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
      const proposal = Proposal.parse(JSON.parse(raw));
      if (Buffer.byteLength(JSON.stringify(proposal.state)) > 8000)
        throw Error("Sandbox state limit");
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
      } catch {
        this.blocked = true;
        throw Error(
          "Sandbox cleanup uncertain; operator reconciliation required",
        );
      } finally {
        this.active--;
      }
    }
  }
}
