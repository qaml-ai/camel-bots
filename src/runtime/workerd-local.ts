import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { CodeExecutor, Guest } from "./codemode.ts";
import { errorText, type WireMessage } from "./rpc.ts";
import {
  DEFAULT_WORKERD_CONNECT_TIMEOUT_MS,
  WorkerdClient,
  WorkerdExec,
  type WorkerdScopeOptions,
  workerdSettings,
} from "./workerd-exec.ts";

const DEFAULT_LOCAL_STARTUP_TIMEOUT_MS = 15_000;
const READY_POLL_INTERVAL_MS = 25;

export interface LocalWorkerdExecOptions {
  /** Remote workerd URL; overrides `WORKERD_URL` and skips spawning a local subprocess. */
  url?: string;
  /** Optional Bearer token for a remote workerd service. */
  authToken?: string;
  /** Maximum concurrent executions (default: `WORKERD_MAX_CONCURRENT` or 128). */
  max?: number;
  /** WebSocket upgrade handshake timeout in ms (default: 10_000). */
  connectTimeoutMs?: number;
  /** Explicit path to the `workerd` binary when running locally. */
  binary?: string;
  /** Explicit path to the built `workerd/dist` directory containing `worker.js` and `.wasm` modules. */
  distDir?: string;
  /** How long to wait for a local `workerd serve` subprocess to report `/ready` (default: 15_000 ms). */
  startupTimeoutMs?: number;
  /** Environment variables to inspect for `WORKERD_URL`, `WORKERD_AUTH_TOKEN`, `WORKERD_MAX_CONCURRENT`, and `WORKERD_BIN`. */
  env?: NodeJS.ProcessEnv;
}

/** Built `@camel-bots/workerd` bundle directory (`workerd/dist`). */
export function workerdDistDir(): string {
  return fileURLToPath(new URL("../../workerd/dist", import.meta.url));
}

/**
 * Locate the `workerd` binary on this machine:
 * `WORKERD_BIN`, root `node_modules/.bin/workerd`, `workerd/node_modules/.bin/workerd`,
 * `/usr/local/bin/workerd`, or the local PoC fallback `/tmp/camel-bots-workerd-quickjs-poc/bin/workerd`.
 */
export function workerdBinary(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.WORKERD_BIN?.trim();
  if (fromEnv) return fromEnv;
  const candidates = [
    fileURLToPath(new URL("../../node_modules/.bin/workerd", import.meta.url)),
    fileURLToPath(new URL("../../workerd/node_modules/.bin/workerd", import.meta.url)),
    "/usr/local/bin/workerd",
    "/tmp/camel-bots-workerd-quickjs-poc/bin/workerd",
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

/**
 * Whether `workerd` can execute bot code here: either `WORKERD_URL` points at a running service,
 * or both the `workerd` binary and built `workerd/dist` bundle (`worker.js`, `quickjs.wasm`) exist.
 */
export function workerdAvailable(env: NodeJS.ProcessEnv = process.env, distDir = workerdDistDir()): boolean {
  if (env.WORKERD_URL?.trim()) return true;
  const bin = workerdBinary(env);
  if (!bin || !existsSync(bin)) return false;
  return existsSync(join(distDir, "worker.js"))
    && existsSync(join(distDir, "quickjs.wasm"));
}

async function allocateLoopbackPort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  await new Promise<void>(resolve => server.close(() => resolve()));
  if (!port) throw new Error("Failed to allocate an ephemeral loopback port for local workerd");
  return port;
}

function renderLocalCapnp(port: number, authToken: string): string {
  return `using Workerd = import "/workerd/workerd.capnp";

const config :Workerd.Config = (
  services = [
    (name = "main", worker = .mainWorker),
    (name = "do-storage", disk = (path = "do-storage", writable = true)),
  ],
  sockets = [
    (name = "http", address = "127.0.0.1:${port}", http = (), service = "main"),
  ],
);

const mainWorker :Workerd.Worker = (
  modules = [
    (name = "worker.js", esModule = embed "worker.js"),
    (name = "quickjs.wasm", wasm = embed "quickjs.wasm"),
  ],
  compatibilityDate = "2026-04-01",
  durableObjectNamespaces = [
    (className = "BotShardDO", uniqueKey = "camel-bots-bot-shard-do", enableSql = true),
  ],
  durableObjectStorage = (localDisk = "do-storage"),
  bindings = [
    (name = "BOT_SHARD_DO", durableObjectNamespace = "BotShardDO"),
    (name = "WORKERD_AUTH_TOKEN", text = "${authToken}"),
  ],
);
`;
}

/**
 * `CodeExecutor` backed by `cloudflare/workerd`:
 * - When `WORKERD_URL` (or `options.url`) is set, delegates directly to `WorkerdExec` with zero subprocess startup.
 * - Otherwise, lazily spawns a local `workerd serve` subprocess on an ephemeral loopback port on the first `open()`,
 *   waits for `GET /ready` 200, and tears down both process and temp directory cleanly on `close()` or process exit.
 */
export class LocalWorkerdExec implements CodeExecutor {
  readonly max: number;
  private readonly connectTimeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly binaryOverride: string | undefined;
  private readonly distDir: string;
  private readonly env: NodeJS.ProcessEnv;

  private inner: WorkerdExec | undefined;
  private starting: Promise<WorkerdExec> | undefined;
  private child: ChildProcess | undefined;
  private tmpDir: string | undefined;
  private remoteAuthToken: string | undefined;
  private localAuthToken: string | undefined;
  private closed = false;
  private readonly pendingStart = new Set<(reason: string) => void>();

  private readonly onProcessExit = () => {
    this.killSyncAndCleanup();
  };

  constructor(options: LocalWorkerdExecOptions = {}) {
    this.env = options.env ?? process.env;
    const settings = workerdSettings(this.env);
    this.max = options.max ?? settings.max;
    if (!Number.isInteger(this.max) || this.max < 1) {
      throw new Error("Invalid workerd concurrency limit");
    }
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_WORKERD_CONNECT_TIMEOUT_MS;
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_LOCAL_STARTUP_TIMEOUT_MS;
    this.binaryOverride = options.binary;
    this.distDir = options.distDir ?? workerdDistDir();

    const remoteUrl = options.url?.trim() || settings.url;
    if (remoteUrl) {
      const authToken = options.authToken?.trim() || settings.authToken;
      this.remoteAuthToken = authToken;
      this.inner = new WorkerdExec({
        url: remoteUrl,
        ...(authToken ? { authToken } : {}),
        max: this.max,
        connectTimeoutMs: this.connectTimeoutMs,
      });
    }
  }

  get running(): number {
    return (this.inner?.running ?? 0) + this.pendingStart.size;
  }

  get queued(): number {
    return this.inner?.queued ?? 0;
  }

  scoped(scope: WorkerdScopeOptions): CodeExecutor {
    return {
      open: () => this.openWithScope(scope),
    };
  }

  /** Ensure workerd is running and return a `WorkerdClient` pointing at it. */
  async client(): Promise<WorkerdClient> {
    const exec = await this.ensureStarted();
    const authToken = this.remoteAuthToken ?? this.localAuthToken;
    return new WorkerdClient({ url: exec.url, ...(authToken ? { authToken } : {}) });
  }

  open(): Guest {
    return this.openWithScope(undefined);
  }

  private openWithScope(scope: WorkerdScopeOptions | undefined): Guest {
    if (this.closed) {
      return closedGuest("Workerd executor closed");
    }
    if (this.inner) {
      return scope ? this.inner.scoped(scope).open() : this.inner.open();
    }

    let innerGuest: Guest | undefined;
    const queued: WireMessage[] = [];
    let listener: { onMessage: (message: unknown) => void; onClose: (reason: string) => void } | undefined;
    let earlyClose: string | undefined;
    let ended = false;
    let closeNotified = false;

    const notifyClose = (reason: string) => {
      if (closeNotified) return;
      closeNotified = true;
      if (listener) listener.onClose(reason);
      else earlyClose = reason;
    };

    const abortPending = (reason: string) => {
      this.pendingStart.delete(abortPending);
      if (ended) return;
      ended = true;
      queued.length = 0;
      notifyClose(reason);
    };

    this.pendingStart.add(abortPending);

    const guest: Guest = {
      get dispatched(): boolean {
        return innerGuest ? innerGuest.dispatched : false;
      },
      send(message: WireMessage) {
        if (ended || closeNotified) return;
        if (innerGuest) innerGuest.send(message);
        else queued.push(message);
      },
      listen(onMessage, onClose) {
        listener = { onMessage, onClose };
        if (innerGuest) {
          innerGuest.listen(onMessage, onClose);
        } else if (earlyClose !== undefined) {
          const reason = earlyClose;
          earlyClose = undefined;
          queueMicrotask(() => onClose(reason));
        }
      },
      end: () => {
        if (ended) return;
        ended = true;
        this.pendingStart.delete(abortPending);
        queued.length = 0;
        innerGuest?.end();
      },
    };

    void this.ensureStarted().then(
      inner => {
        this.pendingStart.delete(abortPending);
        if (ended || this.closed) return;
        innerGuest = scope ? inner.scoped(scope).open() : inner.open();
        if (listener) {
          innerGuest.listen(listener.onMessage, listener.onClose);
        }
        for (const message of queued.splice(0)) {
          innerGuest.send(message);
        }
      },
      error => {
        this.pendingStart.delete(abortPending);
        if (ended) return;
        ended = true;
        queued.length = 0;
        notifyClose(`Local workerd failed to start (${errorText(error)})`);
      },
    );

    return guest;
  }

  private ensureStarted(): Promise<WorkerdExec> {
    if (this.inner) return Promise.resolve(this.inner);
    if (this.starting) return this.starting;
    const promise = this.startLocal().catch(error => {
      if (this.starting === promise) this.starting = undefined;
      throw error;
    });
    this.starting = promise;
    return promise;
  }

  private async startLocal(): Promise<WorkerdExec> {
    const bin = this.binaryOverride?.trim() || workerdBinary(this.env);
    if (!bin || !existsSync(bin)) {
      throw new Error("workerd binary not found (run `npm install` or set WORKERD_BIN)");
    }
    for (const file of ["worker.js", "quickjs.wasm"]) {
      const target = join(this.distDir, file);
      if (!existsSync(target)) {
        throw new Error(`workerd bundle missing ${file} in ${this.distDir} (run \`npm run build:workerd\`)`);
      }
    }

    const port = await allocateLoopbackPort();
    if (this.closed) throw new Error("Workerd executor closed");

    const dir = mkdtempSync(join(tmpdir(), "camel-workerd-local-"));
    this.tmpDir = dir;
    try {
      mkdirSync(join(dir, "do-storage"), { recursive: true });
      for (const file of ["worker.js", "quickjs.wasm"]) {
        symlinkSync(join(this.distDir, file), join(dir, file));
      }
      const localAuthToken = randomBytes(32).toString("hex");
      this.localAuthToken = localAuthToken;
      const configPath = join(dir, "config.capnp");
      writeFileSync(configPath, renderLocalCapnp(port, localAuthToken), "utf8");

      const child = spawn(bin, ["serve", configPath, "config"], {
        cwd: dir,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...this.env },
      });
      this.child = child;
      process.once("exit", this.onProcessExit);

      let stderrTail = "";
      let spawnError: Error | undefined;
      let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;

      child.stderr?.on("data", (chunk: Buffer) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
      });
      child.stdout?.resume();
      child.once("error", error => { spawnError = error; });
      child.once("exit", (code, signal) => {
        exited = { code, signal };
        if (this.child === child) {
          this.child = undefined;
          if (!this.closed) {
            this.inner?.close();
            this.inner = undefined;
            this.starting = undefined;
          }
          this.cleanupTmpDir();
          process.off("exit", this.onProcessExit);
        }
      });

      const baseUrl = `http://127.0.0.1:${port}`;
      const deadline = Date.now() + this.startupTimeoutMs;
      while (Date.now() < deadline) {
        if (this.closed) {
          this.stopChild(child);
          throw new Error("Workerd executor closed");
        }
        if (spawnError) {
          this.stopChild(child);
          throw spawnError;
        }
        if (exited) {
          throw new Error(
            `workerd exited early (code=${exited.code}, signal=${exited.signal})${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
          );
        }
        try {
          const response = await fetch(`${baseUrl}/ready`, { signal: AbortSignal.timeout(500) });
          if (response.ok) {
            // Allow Node to exit if the caller forgot to call close(); open WebSockets keep the loop alive while running.
            child.unref();
            (child.stdout as { unref?: () => void } | null)?.unref?.();
            (child.stderr as { unref?: () => void } | null)?.unref?.();
            const exec = new WorkerdExec({
              url: baseUrl,
              authToken: localAuthToken,
              max: this.max,
              connectTimeoutMs: this.connectTimeoutMs,
            });
            this.inner = exec;
            return exec;
          }
        } catch {
          // Not listening yet; poll again shortly.
        }
        await new Promise(resolve => setTimeout(resolve, READY_POLL_INTERVAL_MS));
      }

      this.stopChild(child);
      throw new Error(
        `workerd did not become ready within ${this.startupTimeoutMs}ms${stderrTail ? `: ${stderrTail.trim()}` : ""}`,
      );
    } catch (error) {
      if (!this.child) {
        this.cleanupTmpDir();
        process.off("exit", this.onProcessExit);
      }
      throw error;
    }
  }

  private stopChild(child: ChildProcess): void {
    if (child.exitCode === null) {
      try { child.kill("SIGTERM"); } catch {}
      const timer = setTimeout(() => {
        if (child.exitCode === null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 1_000);
      timer.unref?.();
      child.once("exit", () => clearTimeout(timer));
    }
  }

  private cleanupTmpDir(): void {
    const dir = this.tmpDir;
    if (!dir) return;
    this.tmpDir = undefined;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }

  private killSyncAndCleanup(): void {
    const child = this.child;
    this.child = undefined;
    if (child && child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch {}
    }
    this.cleanupTmpDir();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const abort of [...this.pendingStart]) abort("Workerd executor closed");
    this.inner?.close();
    this.inner = undefined;
    this.starting = undefined;
    const child = this.child;
    if (child && child.exitCode === null) {
      this.stopChild(child);
      // Keep `onProcessExit` attached until `child` actually exits (the child's exit handler removes it + cleans tmpDir)
      // so an abrupt process exit before SIGTERM completes still reaps the child and temp dir.
    } else {
      this.child = undefined;
      process.off("exit", this.onProcessExit);
      this.cleanupTmpDir();
    }
  }
}

function closedGuest(reason: string): Guest {
  let notified = false;
  return {
    dispatched: false,
    send() {},
    listen(_onMessage, onClose) {
      if (notified) return;
      notified = true;
      queueMicrotask(() => onClose(reason));
    },
    end() {},
  };
}

let shared: WorkerdExec | LocalWorkerdExec | undefined;

/** Process-wide default `CodeExecutor` (used by `executeCode` when no `pool` is supplied). */
export function workerdExec(): WorkerdExec | LocalWorkerdExec {
  if (!shared) {
    const cfg = workerdSettings(process.env);
    shared = cfg.url
      ? new WorkerdExec({
        url: cfg.url,
        ...(cfg.authToken ? { authToken: cfg.authToken } : {}),
        max: cfg.max,
      })
      : new LocalWorkerdExec({ max: cfg.max });
  }
  return shared;
}
