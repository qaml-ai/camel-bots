import { fork, type ChildProcess } from "node:child_process";
import { checkPictureInput, PICTURE_LIMITS, PictureError, type PictureResponse, type RedrawnPicture } from "./picture.ts";

type Waiting = { bytes: Uint8Array; resolve: (picture: RedrawnPicture) => void; reject: (error: unknown) => void };

/** One decoder process per node, with at most four waiting jobs. A failed process is replaced on the next job. */
export class PictureWorker {
  private worker?: ChildProcess;
  private active?: (error: PictureError) => void;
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
      serialization: "advanced", stdio: ["ignore", "ignore", "ignore", "ipc"],
      // The decoder has no use for the node's credentials.
      env: { PATH: process.env.PATH, VIPS_CONCURRENCY: "1", MALLOC_ARENA_MAX: "2" },
    });
    worker.on("error", () => { if (this.worker === worker) this.active?.(new PictureError("worker")); });
    worker.on("exit", () => {
      if (this.worker !== worker) return;
      this.worker = undefined;
      this.active?.(new PictureError("worker"));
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
        const finish = (response: PictureResponse) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          worker.off("message", finish);
          this.active = undefined;
          if ("error" in response) reject(new PictureError(response.error));
          else resolve(response.result);
        };
        this.active = error => finish({ error: error.code });
        const timer = setTimeout(() => finish({ error: "worker" }), this.options.wallMs);
        worker.once("message", finish);
        worker.send(job.bytes, error => { if (error) finish({ error: "worker" }); });
      });
      job.resolve(result);
    } catch (error) {
      // Wait for exit before starting another decoder: native work must never overlap after a timeout.
      if (!(error instanceof PictureError) || error.code === "worker") await this.kill();
      job.reject(error);
    } finally {
      this.worker?.unref(); this.worker?.channel?.unref();
      this.busy = false;
      void this.next();
    }
  }

  private async kill() {
    const worker = this.worker;
    this.worker = undefined;
    if (!worker || worker.exitCode !== null || worker.signalCode !== null) return;
    await new Promise<void>(resolve => { worker.once("exit", () => resolve()); worker.kill("SIGKILL"); });
  }

  async close() {
    this.closed = true;
    for (const job of this.waiting.splice(0)) job.reject(new PictureError("worker"));
    this.active?.(new PictureError("worker"));
    await this.kill();
  }
}
