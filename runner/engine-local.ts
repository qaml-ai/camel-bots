// Same pinned workerd binary/config/module bytes as deployment. Mac uses an
// extra OS sandbox; this is development verification, not gVisor equivalence.
import { spawn, execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, realpathSync, mkdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import {
  RuntimeEvent,
  parseRuntimeProposal,
  type RuntimeBotEvent,
} from "../server/domain.ts";
import { Artifact, verifyArtifact } from "../server/engine.ts";
import { checkStorage } from "./storage.ts";
const root = fileURLToPath(new URL("../", import.meta.url));
export function frame(
  artifact: Artifact,
  event: RuntimeBotEvent,
  operation: "event" | "migrate" = "event",
) {
  verifyArtifact(artifact);
  const source = Buffer.from(artifact.code),
    body = Buffer.from(
      JSON.stringify({
        operation,
        event: RuntimeEvent.parse(event),
        migrations: artifact.migrations,
      }),
    );
  if (source.length > 32000 || body.length > 32000)
    throw Error("Worker input limit");
  const first = Buffer.alloc(4),
    second = Buffer.alloc(4);
  first.writeUInt32BE(source.length);
  second.writeUInt32BE(body.length);
  return Buffer.concat([first, source, second, body]);
}
export function workerdBinary() {
  const name =
    process.platform === "darwin"
      ? process.arch === "arm64"
        ? "darwin-arm64"
        : "darwin-64"
      : process.platform === "linux"
        ? process.arch === "arm64"
          ? "linux-arm64"
          : "linux-64"
        : "unsupported";
  return join(root, "node_modules/@cloudflare/workerd-" + name, "bin/workerd");
}
export async function executeLocal<E extends RuntimeBotEvent>(
  artifact: Artifact,
  event: E,
  directory: string,
  namespace: string,
  operation: "event" | "migrate" = "event",
  // Trusted native component-test fixtures only; never supplied by control APIs.
  testAssets?: string,
) {
  if (process.env.NODE_ENV === "production")
    throw Error(
      "Production tests must use the gVisor runner; no host execution fallback",
    );
  if (process.platform !== "darwin")
    throw Error(
      "Local workerd mode requires Mac OS sandbox; use gVisor on Linux",
    );
  const binary = realpathSync(workerdBinary()),
    bridge = join(root, ".runner-build/bridge"),
    assets = realpathSync(testAssets || join(root, "runner/workerd"));
  const version = execFileSync(binary, ["--version"], {
    env: { PATH: "/usr/bin:/bin" },
    encoding: "utf8",
    timeout: 5000,
  }).trim();
  if (version !== "workerd 2026-10-06")
    throw Error("Pinned workerd unavailable");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  directory = realpathSync(directory);
  checkStorage(directory);
  const temp = realpathSync(mkdtempSync("/tmp/cw-r-"));
  let command = bridge,
    args = [binary, assets, temp, directory, namespace];
  if (process.platform === "darwin") {
    const q = (s: string) => JSON.stringify(s);
    const profile = `(version 1)(allow default)(deny file-read* (subpath "/Users")(subpath "/private/etc")(subpath "/Library/Keychains")(subpath "/private/tmp")(subpath "/private/var/folders"))(allow file-read* (literal ${q(bridge)})(literal ${q(binary)})(subpath ${q(assets)})(subpath ${q(temp)})(subpath ${q(directory)}))(deny file-write* (subpath "/"))(allow file-write* (subpath ${q(temp)})(subpath ${q(directory)}))(deny network*)(allow network* (local unix-socket (path-prefix ${q(temp + "/")}))(remote unix-socket (path-prefix ${q(temp + "/")})))`;
    command = "/usr/bin/sandbox-exec";
    args = ["-p", profile, bridge, ...args];
  }
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const child = spawn(command, args, {
        env: { PATH: "/usr/bin:/bin" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      let bytes = 0,
        output = Buffer.alloc(0),
        done = false;
      const fail = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        child.kill("SIGKILL");
        reject(Error("Worker rejected or exceeded deadline/capabilities"));
      };
      const timer = setTimeout(fail, 5000);
      child.on("error", fail);
      child.stdin.on("error", fail);
      child.stderr.on("data", (b: Buffer) => {
        bytes += b.length;
        if (bytes > 32768) fail();
      });
      child.stdout.on("data", (b: Buffer) => {
        output = Buffer.concat([output, b]);
        if (output.length > 12000) fail();
      });
      child.on("exit", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        code === 0
          ? resolve(output.toString("utf8"))
          : reject(Error("Worker rejected or exceeded deadline/capabilities"));
      });
      child.stdin.end(frame(artifact, event, operation));
    });
    checkStorage(directory);
    return parseRuntimeProposal(event, JSON.parse(raw));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}
