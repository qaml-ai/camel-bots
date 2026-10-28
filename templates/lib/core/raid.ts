// Raid mode: one per server, shared by every module (core.raid). Verification starts it from presses and joins,
// moderation from message waves; welcome and the AI modules go quiet while it is on. It ends by itself once its time
// is up (a core timer), or when staff end it, and the bus says so (raid:started, raid:ended). Its row lives with the
// server's settings (core_settings, module "core.raid"), so reading it on a message costs no query of its own.
import type { Scope } from "./scope.ts";
import type { Raid, RaidStart, Timer } from "./module.ts";
import { readRow, writeRow } from "./settings.ts";
import { cancelTimer, setTimer } from "./timers.ts";
import { emit } from "./bus.ts";

const ROW = "core.raid";
/** Its core timer: kind, with the server as key. */
export const RAID_TIMER = "raid";
const MINUTE = 60_000;
/** How long a staff end keeps it from starting by itself again. */
const HOLD_MS = 60 * MINUTE;

type Row = { on?: Raid; heldUntil?: number };

async function row(scope: Scope, guild: string): Promise<Row> {
  return ((await readRow(scope, guild, ROW)) ?? {}) as Row;
}

export async function getRaid(scope: Scope, guild: string): Promise<Raid | null> {
  const { on } = await row(scope, guild);
  return on && on.until > Date.now() ? on : null;
}

export async function startRaid(scope: Scope, from: string, guild: string, options: { by: string; reason: string; ms?: number; force?: boolean }): Promise<RaidStart> {
  const now = Date.now();
  const ms = Math.min(Math.max(options.ms ?? 30 * MINUTE, 5 * MINUTE), 24 * 60 * MINUTE);
  const state = await row(scope, guild);
  if (state.on && state.on.until > now) {
    if (now + ms > state.on.until) {
      await writeRow(scope, guild, ROW, { on: { ...state.on, until: now + ms } });
      await setTimer(scope, "core", { guild, kind: RAID_TIMER, key: guild, when: new Date(now + ms) });
    }
    return "extended";
  }
  // Its time is up but its timer hasn't run (a backlog): it ends first, so every start has its end.
  if (state.on) await finish(scope, from, guild, state.on, "core", true);
  if (!options.force && (state.heldUntil ?? 0) > now) return "held";
  const on: Raid = { since: now, until: now + ms, by: options.by, reason: options.reason };
  await writeRow(scope, guild, ROW, { on });
  await setTimer(scope, "core", { guild, kind: RAID_TIMER, key: guild, when: new Date(on.until) });
  await emit(scope, from, "raid:started", { guild, ...on });
  return "started";
}

export async function endRaid(scope: Scope, from: string, guild: string, by: string): Promise<boolean> {
  const { on } = await row(scope, guild);
  if (!on) return false;
  await cancelTimer(scope, "core", { guild, kind: RAID_TIMER, key: guild });
  await finish(scope, from, guild, on, by, false);
  return true;
}

/** Its timer: over by its due time (as a preview's early alarm sees it), it ends; moved later, it waits on. */
export async function raidTimer(scope: Scope, timer: Timer): Promise<void> {
  const { on } = await row(scope, timer.guild);
  if (!on) return;
  if (on.until > timer.due) {
    await setTimer(scope, "core", { guild: timer.guild, kind: RAID_TIMER, key: timer.guild, when: new Date(on.until) });
    return;
  }
  await finish(scope, "core", timer.guild, on, "core", true);
}

async function finish(scope: Scope, from: string, guild: string, on: Raid, by: string, quiet: boolean): Promise<void> {
  await writeRow(scope, guild, ROW, quiet ? {} : { heldUntil: Date.now() + HOLD_MS });
  await emit(scope, from, "raid:ended", { guild, since: on.since, endedAt: Date.now(), by, quiet });
}
