// Timers: as many as modules like, across every server, on one alarm. A bot has 200 pending alarms and 25 schedules in
// all, so modules never call ctx.schedule themselves: a timer is a row in core_timers, and one alarm (TIMER_ALARM) is
// kept set for the soonest. When it fires, due timers run oldest first for a few seconds (RUN_MS, so a burst never
// holds the bot's other events up) and until the run has made STOP_CALLS platform calls (an event may make 1,000, and
// its failure undoes every timer that ran), each in its module's `timer` handler, and the alarm is set again: a second
// later while some are still due, else for the next one.
import type { Json, ScheduleEvent } from "camel-bots";
import type { Scope } from "./scope.ts";
import { moduleById, runOver } from "./scope.ts";
import type { AnyModule, Timer, TimerInput, TimerRef } from "./module.ts";
import { errorText } from "./text.ts";

/** The one alarm behind every timer. */
export const TIMER_ALARM = "core:timer";
/** Timers one alarm runs at most; the rest run on the next, a second later. */
const BATCH = 100;
/** What a timer's handler is left at least: past this, the rest wait for the next alarm. */
const ROOM_MS = 4_000;
/** The furthest a delay in ms may reach: past it, a number is a deadline passed as a delay (Date.now() + ms). */
const YEAR_MS = 366 * 86_400_000;

type Row = { module: string; guild: string; kind: string; key: string; due: number; data: string | null; tries: number };

/** When `when` is, in epoch ms: a Date, or a delay in ms from now. */
export function dueTime(when: Date | number): number {
  return typeof when === "number" ? Date.now() + when : when.getTime();
}

/**
 * Run the timer at `when`; set again, it moves. `sooner`: it only ever moves earlier (the queue's drain, a debounce,
 * which a stream of changes would otherwise keep pushing back).
 */
export async function setTimer(scope: Scope, module: string, timer: TimerInput, tries = 0): Promise<void> {
  if (typeof timer.when === "number" && Math.abs(timer.when) > YEAR_MS) {
    throw new Error(`[${module}] timer ${timer.kind}:${timer.key}: when is ${timer.when} ms, over a year from now. A number is a delay; a deadline (Date.now() + ms, a stored time) goes in as new Date(deadline)`);
  }
  const due = dueTime(timer.when);
  if (!Number.isFinite(due)) throw new Error(`[${module}] timer ${timer.kind}:${timer.key}: when isn't a time`);
  await scope.ctx.sql.exec(
    `insert into core_timers (module, guild, kind, key, due, data, tries) values (?, ?, ?, ?, ?, ?, ?)
     on conflict (module, guild, kind, key) do update set due = case when ? then min(core_timers.due, excluded.due) else excluded.due end, data = excluded.data, tries = excluded.tries`,
    module, timer.guild, timer.kind, timer.key, due, timer.data === undefined ? null : JSON.stringify(timer.data), tries, timer.sooner ? 1 : 0,
  );
  // Armed for `due`, the timer's time or later: an alarm then runs it either way.
  await armFor(scope, due);
}

export async function cancelTimer(scope: Scope, module: string, timer: TimerRef): Promise<void> {
  await scope.ctx.sql.exec("delete from core_timers where module = ? and guild = ? and kind = ? and key = ?", module, timer.guild, timer.kind, timer.key);
  // The alarm may now fire with nothing due: it then sets itself for the next timer.
}

/** Make sure the alarm fires by `due`. */
async function armFor(scope: Scope, due: number): Promise<void> {
  if (scope.timerDue === undefined) {
    const [row] = await scope.ctx.sql.query<{ value: string }>("select value from core_state where name = 'timer_due'");
    scope.timerDue = row ? Number(row.value) : null;
  }
  const armed = scope.timerDue;
  // Set for sooner already, and not long past (an alarm a minute late was lost: a failed run, a reset preview).
  if (armed !== null && armed <= due && armed > Date.now() - 60_000) return;
  await arm(scope, due);
}

/** Set the alarm for `due`: a second from now at the soonest, within a year (an alarm's range; a later timer waits on). */
async function arm(scope: Scope, due: number): Promise<void> {
  const at = Math.min(Math.max(due, Date.now() + 1_000), Date.now() + 360 * 86_400_000);
  await scope.ctx.schedule.at(TIMER_ALARM, new Date(at));
  await scope.ctx.sql.exec("insert into core_state (name, value) values ('timer_due', ?) on conflict (name) do update set value = excluded.value", String(at));
  scope.timerDue = at;
}

/**
 * The alarm fired: run what is due, then set it for the next timer. In a preview an alarm fired by hand comes early:
 * timers due by the time it was set for run then.
 */
export async function runTimers(scope: Scope, event: ScheduleEvent, run: (module: AnyModule, timer: Timer) => Promise<unknown>): Promise<number> {
  const { sql, schedule } = scope.ctx;
  // If this run is cut off (its time, a crash), the alarm comes back in a minute for what is left.
  await schedule.at(TIMER_ALARM, 60_000);
  scope.timerDue = Date.now() + 60_000;
  const now = Math.max(Date.now(), event.scheduledAt || 0);
  const due = await sql.query<Row>("select module, guild, kind, key, due, data, tries from core_timers where due <= ? order by due, module, guild, kind, key limit ?", now, BATCH);
  let ran = 0;
  for (const row of due) {
    // Out of time or calls: the rest are due still, and the alarm is set for them below.
    if (runOver(scope, ROOM_MS)) break;
    // Gone first: a handler that sets the same timer again sets a new one.
    await sql.exec("delete from core_timers where module = ? and guild = ? and kind = ? and key = ?", row.module, row.guild, row.kind, row.key);
    const module = moduleById(scope, row.module);
    if (!module || scope.broken.has(row.module)) {
      console.warn(`[core] a ${row.module} timer (${row.kind}:${row.key}) has no module to run it: dropped`);
      continue;
    }
    await run(module, { guild: row.guild, kind: row.kind, key: row.key, due: row.due, data: parseData(row.data), tries: row.tries });
    ran++;
  }
  const [next] = await sql.query<{ due: number | null }>("select min(due) as due from core_timers");
  if (next?.due === null || next?.due === undefined) {
    await schedule.cancel(TIMER_ALARM);
    await sql.exec("delete from core_state where name = 'timer_due'");
    scope.timerDue = null;
  } else {
    await arm(scope, next.due);
  }
  return ran;
}

function parseData(data: string | null): Json | null {
  if (data === null) return null;
  try { return JSON.parse(data); } catch (error) { console.warn(`[core] a timer's data isn't JSON: ${errorText(error)}`); return null; }
}
