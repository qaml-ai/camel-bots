import { FREE_TIER } from "@shared/free-tier";
import type { EventOutcome, PreviewAction, PreviewFile, PreviewRun, PreviewRuns, PreviewSchedule } from "../types";

/**
 * The bots' test channels, as the server keeps them (src/api/preview-runs.ts): each run by the person or the pretend
 * camel-builder, written as it starts and again as it ends, so a page following a channel sees both; and the news the
 * builder gets of the person's runs on their next message. In memory: a reload starts the channels afresh.
 */

const runs = new Map<string, PreviewRun[]>();
/** Files uploaded to test channels: the page's own blobs, by id. */
const files = new Map<string, PreviewFile>();
/** The schedules the bots set in their test channels: a dice bot has set a daily roll. */
const schedules = new Map<string, PreviewSchedule[]>();
const nineTomorrow = () => {
  const at = new Date();
  at.setUTCHours(9, 0, 0, 0);
  if (at.getTime() < Date.now()) at.setUTCDate(at.getUTCDate() + 1);
  return at.getTime();
};
const waiting = new Map<string, Set<() => void>>();
let seq = 0;
let rev = 0;
/** The last run the pretend builder was told about. */
let told = 0;
/** What the pretend camel-builder's own turns spent today, and the day's budget. */
const BUILDER_SPENT = 0.12;
const DAILY_USD = FREE_TIER.builderDailyUsd;

/** An id that reads like Discord's. */
let ids = 0;
export const snowflake = () => String(((BigInt(Date.now()) - 1420070400000n) << 22n) + BigInt(ids++ % 4096));

function write(bot: string, run: PreviewRun) {
  const list = runs.get(bot) ?? [];
  runs.set(bot, [...list.filter((other) => other.seq !== run.seq), run].slice(-300));
  for (const wake of waiting.get(bot) ?? []) wake();
  return run;
}

export const mockRuns = {
  start(bot: string, run: Pick<PreviewRun, "actor" | "code" | "clientId" | "request">): PreviewRun {
    return write(bot, { ...run, seq: ++seq, rev: ++rev, at: Date.now(), kind: "run", outcome: null, actions: null, costUsd: 0 });
  },
  finish(bot: string, run: PreviewRun, outcome: EventOutcome, actions: PreviewAction[], costUsd = 0): PreviewRun {
    return write(bot, { ...run, rev: ++rev, outcome, actions, costUsd });
  },
  reset(bot: string, actor: PreviewRun["actor"]): PreviewRun {
    return write(bot, { seq: ++seq, rev: ++rev, at: Date.now(), actor, kind: "reset", code: null, clientId: null, request: null, outcome: null, actions: null, costUsd: 0 });
  },
  /** Runs written after `after`; with `wait`, the first news (or none after a while). */
  async since(bot: string, after: number, options: { wait?: boolean; signal?: AbortSignal } = {}): Promise<PreviewRuns> {
    const now = () => (runs.get(bot) ?? []).filter((run) => run.rev > after).sort((a, b) => a.rev - b.rev);
    if (options.wait && !now().length) {
      await new Promise<void>((resolve) => {
        const set = waiting.get(bot) ?? new Set();
        waiting.set(bot, set);
        const done = () => {
          clearTimeout(timer);
          set.delete(done);
          resolve();
        };
        const timer = setTimeout(done, 20_000);
        set.add(done);
        options.signal?.addEventListener("abort", done, { once: true });
      });
    }
    if (options.signal?.aborted) throw new DOMException("Aborted", "AbortError");
    const found = now();
    return { runs: found, rev: Math.max(after, ...found.map((run) => run.rev)) };
  },
  upload(blob: Blob, options: { name: string; voiceSeconds?: number }): PreviewFile {
    const file: PreviewFile = {
      id: `pf_${(ids++).toString(16).padStart(32, "0")}`, name: options.name, contentType: blob.type || "application/octet-stream", size: blob.size,
      url: URL.createObjectURL(blob), ...(options.voiceSeconds !== undefined ? { voice: { seconds: options.voiceSeconds } } : {}),
    };
    files.set(file.id, file);
    return file;
  },
  file: (id: string) => files.get(id),
  schedules(bot: string, kind: string): PreviewSchedule[] {
    if (!schedules.has(bot)) {
      const daily: PreviewSchedule = { name: "daily-roll", kind: "every", every: "0 9 * * *", nextAt: nineTomorrow(), code: "saved", actor: "person" };
      // `?mockTimers=more`: a reminder set for 4 minutes from now too, which goes off by itself.
      const more = new URLSearchParams(window.location.search).get("mockTimers") === "more";
      const reminder: PreviewSchedule = { name: "remind-rowan", kind: "at", nextAt: Date.now() + 4 * 60_000, code: "saved", actor: "person", auto: true };
      schedules.set(bot, kind === "dice" ? (more ? [daily, reminder] : [daily]) : []);
    }
    return structuredClone(schedules.get(bot)!);
  },
  /** One fired by hand: a schedule moves on (to the next day's, here). */
  ran(bot: string, name: string) {
    const schedule = schedules.get(bot)?.find((entry) => entry.name === name);
    if (schedule) schedule.nextAt = nineTomorrow();
  },
  dropSchedules(bot: string) {
    schedules.set(bot, []);
  },
  /** Today's camel-builder budget: the pretend builder's turns and the previews' AI. */
  budget() {
    const previewsUsd = Math.round([...runs.values()].flat().reduce((sum, run) => sum + run.costUsd, 0) * 1e6) / 1e6;
    return { dailyUsd: DAILY_USD, spentUsd: Math.round((BUILDER_SPENT + previewsUsd) * 1e6) / 1e6, previewsUsd };
  },
  /** What the person tried since the builder was last told, as the block that leads their next message; marks it told. */
  news(nameOf: (bot: string) => string | undefined): string | null {
    const fresh = [...runs.entries()]
      .flatMap(([bot, list]) => list.filter((run) => run.seq > told && run.actor === "person" && (run.kind === "reset" || run.outcome)).map((run) => ({ bot, run })))
      .sort((a, b) => a.run.seq - b.run.seq);
    if (!fresh.length) return null;
    told = Math.max(...fresh.map(({ run }) => run.seq));
    const lines = fresh.slice(-10).map(({ bot, run }) => {
      const what = run.kind === "reset" ? "reset the test data"
        : run.request?.kind === "command" ? `used /${run.request.command}`
        : run.request?.kind === "interaction" ? `clicked ${run.request.customId}`
        : `said “${run.request?.content ?? ""}”`;
      const result = run.kind === "reset" ? "" : !run.outcome?.ok ? ` → error: ${run.outcome?.error ?? ""}` : run.actions?.length ? " → it replied" : " → no reply";
      return `- @${nameOf(bot) ?? bot} #${run.seq} the person ${what}${result}`;
    });
    return ["<preview-news>", "Since your last message, the person tried their bots in the test channel (saved code):", ...lines, "</preview-news>"].join("\n");
  },
};
