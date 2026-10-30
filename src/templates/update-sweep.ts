import type { Claim, Ownership } from "../storage/index.ts";
import { autoUpdatesBatchFromEnv, type TemplateUpdates } from "./update.ts";

export const TEMPLATE_UPDATES_ACTOR = "ops:template-updates";

/** One lease holder checks a small batch every 30 minutes. Settings are read on every pass. */
export class TemplateUpdatesSweep {
  private claim?: Claim;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<unknown>;
  private readonly options: {
    updates: Pick<TemplateUpdates, "enabled" | "sweep">;
    ownership: Pick<Ownership, "holds" | "acquire">;
    intervalMs?: number;
    batch?: () => number;
  };

  constructor(options: TemplateUpdatesSweep["options"]) { this.options = options; }

  start() {
    this.timer ??= setInterval(() => void this.run(), this.options.intervalMs ?? 30 * 60_000);
    this.timer.unref();
  }

  stop() { clearInterval(this.timer); this.timer = undefined; }

  run(): Promise<unknown> {
    return this.running ??= this.round().catch(error => {
      console.error(JSON.stringify({ type: "template_updates_failed", error: (error as Error).message }));
    }).finally(() => { this.running = undefined; });
  }

  private async round() {
    const { updates, ownership } = this.options;
    if (!updates.enabled) return;
    if (!this.claim || !ownership.holds(this.claim)) {
      const taken = await ownership.acquire(TEMPLATE_UPDATES_ACTOR);
      if (!("claim" in taken)) return;
      this.claim = taken.claim;
    }
    return updates.sweep({ limit: this.options.batch?.() ?? autoUpdatesBatchFromEnv(process.env) });
  }
}
