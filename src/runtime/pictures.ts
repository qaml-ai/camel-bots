import { fileURLToPath } from "node:url";
import { limitHit } from "../ops/limit-hits.ts";
import { checkPictureInput, PICTURE_FRAME_BYTES, PICTURE_LIMITS, PictureError, readPictureResponse, type RedrawnAsset, type RedrawnPicture } from "./picture.ts";
import { Confined, sandboxDir } from "./sandbox.ts";

type Waiting = { bytes: Uint8Array; kind: "picture" | "asset"; resolve: (picture: RedrawnAsset) => void; reject: (error: unknown) => void };

/** One decoder per node, at most 60 jobs a minute and four waiting. Unconfirmed exits pause it for 30 seconds. */
export class PictureWorker {
  private worker?: Confined;
  private exited?: Promise<void>;
  private active?: (error: PictureError) => void;
  private stopping?: Promise<void>;
  private busy = false;
  private closed = false;
  private dirty?: ReturnType<typeof setTimeout>;
  private rate = { at: 0, used: 0 };
  private readonly waiting: Waiting[] = [];
  private readonly options: { wallMs: number; workerUrl: URL; now: () => number };

  constructor(options: { wallMs?: number; workerUrl?: URL; now?: () => number } = {}) {
    this.options = { wallMs: options.wallMs ?? PICTURE_LIMITS.wallMs,
      workerUrl: options.workerUrl ?? new URL("../parse-job.ts", import.meta.url), now: options.now ?? Date.now };
  }

  redraw(bytes: Uint8Array): Promise<RedrawnPicture> {
    return this.enqueue(bytes, "picture");
  }

  redrawAsset(bytes: Uint8Array): Promise<RedrawnAsset> {
    return this.enqueue(bytes, "asset");
  }

  private enqueue(bytes: Uint8Array, kind: "picture"): Promise<RedrawnPicture>;
  private enqueue(bytes: Uint8Array, kind: "asset"): Promise<RedrawnAsset>;
  private async enqueue(bytes: Uint8Array, kind: Waiting["kind"]): Promise<RedrawnAsset> {
    checkPictureInput(bytes, kind);
    if (this.closed || this.dirty) throw new PictureError("worker");
    const now = this.options.now();
    if (!this.rate.used || now - this.rate.at >= 60_000) this.rate = { at: now, used: 0 };
    if (this.rate.used >= 60) {
      limitHit("pictures_node_rate", null, null, 60, now);
      throw new PictureError("busy");
    }
    if (this.busy && this.waiting.length >= PICTURE_LIMITS.queue) throw new PictureError("busy");
    this.rate.used++;
    return new Promise((resolve, reject) => {
      this.waiting.push({ bytes, kind, resolve, reject });
      void this.next();
    });
  }

  private spawn() {
    // Confined's empty environment has no PATH; keep the same Node version in the local fallback.
    return new Confined("parse", { command: process.execPath, args: ["--experimental-strip-types", "--disable-warning=ExperimentalWarning",
      `--max-old-space-size=${PICTURE_LIMITS.memoryMb}`, fileURLToPath(this.options.workerUrl)] }, PICTURE_FRAME_BYTES);
  }

  private refuseWaiting() {
    this.closed = true;
    for (const job of this.waiting.splice(0)) job.reject(new PictureError("worker"));
  }

  private async next() {
    if (this.busy || this.closed || this.dirty) return;
    const job = this.waiting.shift();
    if (!job) return;
    this.busy = true;
    try {
      const confined = !!sandboxDir();
      const worker = this.worker = this.spawn();
      let ended!: () => void;
      this.exited = new Promise<void>(resolve => { ended = resolve; });
      const result = await new Promise<RedrawnAsset>((resolve, reject) => {
        let settled = false;
        const finish = (response: RedrawnAsset | PictureError) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.active = undefined;
          if (response instanceof PictureError) reject(response);
          else resolve(response);
        };
        this.active = finish;
        // Keep this deadline referenced even if the child disconnects without exiting or replying.
        const timer = setTimeout(() => finish(new PictureError("worker", {
          cause: new Error(`Picture worker timed out after ${this.options.wallMs} ms`),
        })), this.options.wallMs);
        worker.listen(message => {
          if (settled) return;
          try { finish(readPictureResponse(message, job.kind)); }
          catch (error) { finish(error instanceof PictureError ? error : new PictureError("worker")); }
        }, ({ code, signal, error }) => {
          // A broken socket does not confirm that the launcher reaped its child. Do not start another decoder.
          if (confined && error) this.waitForExit();
          ended();
          finish(new PictureError("worker", { cause: new Error(`Picture worker exited (${error ?? (signal ? `signal ${signal}` : `code ${code}`)})`) }));
        });
        try { worker.send({ bytes: Buffer.from(job.bytes).toString("base64"), ...(job.kind === "asset" ? { kind: "asset" } : {}) }); }
        catch (error) { finish(new PictureError("worker", { cause: error })); }
      });
      await this.kill();
      if (this.closed || this.dirty) throw new PictureError("worker");
      job.resolve(result);
    } catch (error) {
      await this.kill();
      job.reject(error instanceof PictureError ? error : new PictureError("worker", { cause: error }));
    } finally {
      this.busy = false;
      if (!this.closed && this.waiting.length) void this.next();
    }
  }

  private waitForExit(exited?: Promise<void>) {
    console.error(JSON.stringify({ type: exited ? "picture_worker_exit_delayed" : "picture_worker_socket_error", retryMs: 30_000 }));
    clearTimeout(this.dirty);
    for (const job of this.waiting.splice(0)) job.reject(new PictureError("worker"));
    const reopen = () => {
      if (this.dirty !== timer) return;
      clearTimeout(timer);
      this.dirty = undefined;
    };
    const timer = this.dirty = setTimeout(reopen, 30_000);
    timer.unref();
    // A socket error cannot confirm exit. An older exit must not clear its new pause.
    void exited?.then(reopen);
  }

  private kill(): Promise<void> {
    if (this.stopping) return this.stopping;
    const worker = this.worker;
    this.worker = undefined;
    if (!worker || worker.closed) return Promise.resolve();
    const exited = this.exited!;
    this.stopping = new Promise<void>(resolve => {
      const finish = () => { clearTimeout(timer); resolve(); };
      const abandon = () => { this.waitForExit(exited); finish(); };
      const timer = setTimeout(abandon, 1000);
      void exited.then(finish);
      try { worker.kill(); } catch { abandon(); }
    }).finally(() => { this.stopping = undefined; });
    return this.stopping;
  }

  async close() {
    this.refuseWaiting();
    this.active?.(new PictureError("worker"));
    await this.kill();
  }
}
