import { fork, type ChildProcess } from "node:child_process";
import { Socket } from "node:net";
import { checkPictureInput, PICTURE_LIMITS, PictureError, type PictureResponse, type RedrawnPicture } from "./picture.ts";

type Waiting = { bytes: Uint8Array; resolve: (picture: RedrawnPicture) => void; reject: (error: unknown) => void };

/** One decoder process per node, with at most four waiting jobs. A failed process is replaced on the next job. */
export class PictureWorker {
  private worker?: ChildProcess;
  private active?: (error: PictureError) => void;
  private stopping?: Promise<void>;
  private busy = false;
  private closed = false;
  private readonly waiting: Waiting[] = [];
  private readonly options: { wallMs: number; workerUrl: URL };

  constructor(options: { wallMs?: number; workerUrl?: URL } = {}) {
    this.options = { wallMs: options.wallMs ?? PICTURE_LIMITS.wallMs, workerUrl: options.workerUrl ?? new URL("./picture-worker.ts", import.meta.url) };
  }

  async redraw(bytes: Uint8Array): Promise<RedrawnPicture> {
    checkPictureInput(bytes);
    if (this.closed) throw new PictureError("worker");
    if (this.busy && this.waiting.length >= PICTURE_LIMITS.queue) throw new PictureError("busy");
    return new Promise((resolve, reject) => {
      this.waiting.push({ bytes, resolve, reject });
      void this.next();
    });
  }

  private spawn() {
    const worker = fork(this.options.workerUrl, [], {
      execArgv: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", `--max-old-space-size=${PICTURE_LIMITS.memoryMb}`, "--expose-gc"],
      serialization: "advanced", stdio: ["ignore", "ignore", "pipe", "ipc"],
      // The decoder has no use for the node's credentials.
      env: { PATH: process.env.PATH, VIPS_CONCURRENCY: "1", MALLOC_ARENA_MAX: "2" },
    });
    let stderr = "";
    worker.stderr?.setEncoding("utf8");
    worker.stderr?.on("data", chunk => { stderr = (stderr + chunk).slice(-4096); });
    // Stderr is diagnostic only; the job's child, IPC channel and deadline keep it alive.
    if (worker.stderr instanceof Socket) worker.stderr.unref();
    worker.on("error", error => { if (this.worker === worker) this.active?.(new PictureError("worker", { cause: error })); });
    // close follows exit and drains stderr, including failures while importing sharp.
    worker.on("close", (code, signal) => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.active?.(new PictureError("worker", { cause: new Error(
        `Picture worker exited (${signal ? `signal ${signal}` : `code ${code}`})${stderr.trim() ? `: ${stderr.trim()}` : ""}`) }));
    });
    return worker;
  }

  private async next() {
    if (this.busy || this.closed) return;
    const job = this.waiting.shift();
    if (!job) return;
    this.busy = true;
    try {
      const worker = this.worker ??= this.spawn();
      worker.ref(); worker.channel?.ref();
      const result = await new Promise<RedrawnPicture>((resolve, reject) => {
        let settled = false;
        const finish = (response: PictureResponse | PictureError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.off("message", finish);
          this.active = undefined;
          if (response instanceof PictureError) reject(response);
          else if ("error" in response) reject(new PictureError(response.error));
          else resolve(response.result);
        };
        this.active = finish;
        // Keep this deadline referenced even if the child disconnects without exiting or replying.
        const timer = setTimeout(() => finish(new PictureError("worker", {
          cause: new Error(`Picture worker timed out after ${this.options.wallMs} ms`),
        })), this.options.wallMs);
        worker.once("message", finish);
        try {
          worker.send(job.bytes, error => { if (error) finish(new PictureError("worker", { cause: error })); });
        } catch (error) { finish(new PictureError("worker", { cause: error })); }
      });
      job.resolve(result);
    } catch (error) {
      // Wait for exit before starting another decoder: native work must never overlap after a timeout.
      if (!(error instanceof PictureError) || error.code === "worker") await this.kill();
      job.reject(error instanceof PictureError ? error : new PictureError("worker", { cause: error }));
    } finally {
      this.busy = false;
      if (!this.closed && this.waiting.length) void this.next();
      else { this.worker?.unref(); this.worker?.channel?.unref(); }
    }
  }

  private kill(): Promise<void> {
    if (this.stopping) return this.stopping;
    const worker = this.worker;
    this.worker = undefined;
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return Promise.resolve();
    // close() also kills idle, unreferenced workers. Keep the exit wait alive.
    worker.ref(); worker.channel?.ref();
    this.stopping = new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); worker.off("exit", finish); resolve(); };
      const abandon = () => {
        // Never overlap native decoders if the OS fails to report the killed process's exit.
        this.closed = true;
        for (const job of this.waiting.splice(0)) job.reject(new PictureError("worker"));
        worker.unref(); worker.channel?.unref(); worker.stderr?.destroy();
        finish();
      };
      const timer = setTimeout(abandon, 1000);
      worker.once("exit", finish);
      try { worker.kill("SIGKILL"); } catch { abandon(); }
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  async close() {
    this.closed = true;
    for (const job of this.waiting.splice(0)) job.reject(new PictureError("worker"));
    this.active?.(new PictureError("worker"));
    await this.kill();
  }
}
