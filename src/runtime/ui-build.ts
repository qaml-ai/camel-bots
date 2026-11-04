import { fork } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import type { BotManifest } from "../types.ts";
import { BUNDLE_LIMITS, BUILD_LIMITS, BundleError, type Problem } from "./build.ts";

export interface BotUiArtifact {
  html: string;
  csp: string;
  hash: string;
  sourceHash: string;
  contractHash: string;
  buildVersion: string;
  bytes: number;
}
export type BotUiBuildManifest = Pick<BotManifest, "ui" | "rpc">;
export interface UiBuildJob { sources: Record<string, string>; manifest: BotUiBuildManifest; appOrigin: string }
export type UiBuildResponse = { artifact: BotUiArtifact } | { error: { message: string; problems: Problem[] } };

/** Check the entire project before partitioning it: UI files do not create a second source-size allowance. */
export function checkUiProjectSize(sources: Record<string, string>): void {
  const paths = Object.keys(sources);
  if (paths.length > BUNDLE_LIMITS.files) throw new BundleError("Too many files", [{ message: `A bot has at most ${BUNDLE_LIMITS.files} files` }]);
  let total = 0;
  for (const path of paths) {
    const size = typeof sources[path] === "string" ? Buffer.byteLength(sources[path]) : Infinity;
    if (size > BUNDLE_LIMITS.fileBytes) throw new BundleError("A file is too large", [{ file: path, message: `at most ${BUNDLE_LIMITS.fileBytes} bytes of text` }]);
    total += size;
  }
  if (total > BUNDLE_LIMITS.totalBytes) throw new BundleError("Too large", [{ message: `A bot's files add up to at most ${BUNDLE_LIMITS.totalBytes} bytes` }]);
}

/** A separate killable worker contains HTML parsing, browser bundling and DOM/JSX typechecking. */
export class UiBuilds {
  private readonly workers: number;
  private readonly wallMs: number;
  private readonly memoryMb: number;
  private active = 0;
  private closed = false;
  private readonly waiting: Array<{ resolve: () => void; reject: (error: Error) => void }> = [];
  private readonly running = new Set<ChildProcess>();
  constructor(options: { workers?: number; wallMs?: number; memoryMb?: number } = {}) {
    this.workers = options.workers ?? 2;
    this.wallMs = options.wallMs ?? BUILD_LIMITS.wallMs;
    this.memoryMb = options.memoryMb ?? BUILD_LIMITS.memoryMb;
  }
  async build(sources: Record<string, string>, manifest: BotUiBuildManifest, appOrigin: string): Promise<BotUiArtifact | null> {
    if (this.closed) throw new Error("The UI builder is closed");
    checkUiProjectSize(sources);
    if (!manifest.ui) return null;
    if (this.active >= this.workers) await new Promise<void>((resolve, reject) => this.waiting.push({ resolve, reject }));
    else this.active++;
    try {
      return await new Promise<BotUiArtifact>((resolve, reject) => {
        const argv: string[] = [];
        for (let at = 0; at < process.execArgv.length; at++) {
          const arg = process.execArgv[at]!;
          if (["-e", "--eval", "-p", "--print", "-pe"].includes(arg)) { at++; continue; }
          if (/^(--eval|--print|--input-type|--max-old-space-size)(=|$)/.test(arg)) continue;
          argv.push(arg);
        }
        const worker = fork(new URL("./ui-build-worker.ts", import.meta.url), [], {
          execArgv: [...argv, `--max-old-space-size=${this.memoryMb}`], stdio: ["ignore", "ignore", "pipe", "ipc"],
        });
        this.running.add(worker);
        let settled = false, stderr = "";
        const finish = (error?: Error, artifact?: BotUiArtifact) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.kill("SIGKILL");
          this.running.delete(worker);
          if (error) reject(error); else resolve(artifact!);
        };
        const timer = setTimeout(() => finish(new BundleError("The UI check took too long", [{ message: `It ran past ${this.wallMs / 1000} s; simplify the page or its types` }])), this.wallMs);
        worker.stderr!.setEncoding("utf8").on("data", (chunk: string) => { stderr = (stderr + chunk).slice(-4096); });
        worker.on("message", (response: UiBuildResponse) => {
          if ("error" in response) finish(new BundleError(response.error.message, response.error.problems));
          else finish(undefined, response.artifact);
        });
        worker.on("error", error => finish(error));
        worker.on("exit", (_code, signal) => finish(new BundleError("The UI check stopped", [{ message: signal === "SIGABRT" || /heap out of memory|Allocation failed/.test(stderr)
          ? `It needed over ${this.memoryMb} MB; simplify the page or its types` : "The browser build worker stopped; try the check again" }])));
        worker.send({ sources, manifest, appOrigin } satisfies UiBuildJob);
      });
    } finally {
      const next = this.waiting.shift();
      if (next) next.resolve();
      else this.active--;
    }
  }
  /** Stop active workers on shutdown. Idle builds hold no processes or handles. */
  close(): void {
    this.closed = true;
    for (const waiter of this.waiting.splice(0)) waiter.reject(new Error("The UI builder is closed"));
    for (const worker of this.running) worker.kill("SIGKILL");
  }
}

const builds = new UiBuilds();
export const buildBotUi = (sources: Record<string, string>, manifest: BotUiBuildManifest, appOrigin: string): Promise<BotUiArtifact | null> => builds.build(sources, manifest, appOrigin);
