/**
 * Service-level metrics as CloudWatch Embedded Metric Format log lines (docs/operations/slos.md): CloudWatch Logs
 * extracts them from the nodes' log group into namespace CamelBots, so publishing needs no API calls or IAM, and
 * infra/terraform/slo.tf alarms on them. One line per bot event, interaction, agent turn and watcher round. Dimensions
 * are few and bounded (an event's kind, an outcome, a limit's name): never a bot, a user or text anyone wrote.
 *
 * Off unless METRICS=emf (production sets it): tests and local nodes print nothing. Tests capture lines with
 * `setMetricSink`.
 */
import type { BotEvent, EventOutcome } from "../types.ts";

export const NAMESPACE = "CamelBots";

/** Events people sent (not a schedule's or an agent's) waiting longer than this before their handler starts are slow. */
export const SLOW_EVENT_MS = 3_000;
/** Discord drops an interaction not acknowledged this long after it was made: its user sees "This interaction failed". */
export const INTERACTION_DEADLINE_MS = 3_000;

type Unit = "Count" | "Milliseconds" | "Percent" | "None";
type Value = number | [number, Unit];

let sink: ((line: string) => void) | null = process.env.METRICS === "emf" ? line => console.log(line) : null;

/** Where lines go: stdout when METRICS=emf, else nowhere; tests pass their own (and `null` to turn it off again). */
export function setMetricSink(next: ((line: string) => void) | null) {
  sink = next;
}

/**
 * One EMF line: each directive publishes its metrics under each of its dimension sets (names from `dimensions`).
 * Undefined metrics are left out, and a directive left with none is dropped.
 */
export function metricLine(
  type: string,
  line: { dimensions?: Record<string, string>; directives: Array<{ rollups: string[][]; metrics: Record<string, Value | undefined> }>; properties?: Record<string, unknown> },
  now = Date.now(),
): string {
  const values: Record<string, number> = {};
  const directives = line.directives.flatMap(({ rollups, metrics }) => {
    const present = Object.entries(metrics).filter((entry): entry is [string, Value] => entry[1] !== undefined);
    for (const [name, value] of present) values[name] = Array.isArray(value) ? value[0] : value;
    return present.length ? [{ Namespace: NAMESPACE, Dimensions: rollups, Metrics: present.map(([name, value]) => ({ Name: name, Unit: Array.isArray(value) ? value[1] : "Count" })) }] : [];
  });
  return JSON.stringify({ _aws: { Timestamp: now, CloudWatchMetrics: directives }, type, ...line.properties, ...line.dimensions, ...values });
}

function emit(type: string, line: Parameters<typeof metricLine>[1]) {
  if (!sink) return;
  try { sink(metricLine(type, line)); } catch {}
}

/** Who started an event: a person (a message, command, button, reaction, join...) or the bot's own (a schedule, an agent's turn or tool call). */
export const eventSource = (kind: BotEvent["kind"]): "person" | "system" => kind === "schedule" || kind === "agent" || kind === "tool" ? "system" : "person";

/**
 * How a bot event ended, for the platform's success rate: `ok`; `code`, the bot's own (its code threw, or it ran out of
 * CPU, time or memory); `host`, ours (the runtime or a commit failed: EventOutcome.reason "host"); `not_run`, ours too
 * (its owner could not be reached, so its sender retries it).
 */
export type EventResult = "ok" | "code" | "host" | "not_run";

export const eventResult = (outcome: Pick<EventOutcome, "ok" | "reason">): EventResult => outcome.ok ? "ok" : outcome.reason === "host" ? "host" : "code";

/**
 * A bot event, on the node that ran it (or, `not_run`, that could not reach it): `startedAt` is when its handler started.
 * Its delay is from the event's own time (Discord's, or the schedule's) to then; handled, to now. A person's event
 * waiting over SLOW_EVENT_MS is slow (`SlowEvents`); `host` and `not_run` are the platform's failures (`FailedEvents`).
 */
export function recordBotEvent(event: Pick<BotEvent, "kind" | "at">, result: EventResult, startedAt = Date.now(), now = Date.now()) {
  const source = eventSource(event.kind);
  const delay = Math.max(0, startedAt - event.at);
  emit("bot_event", {
    dimensions: { Kind: event.kind, Outcome: result, Source: source },
    directives: [
      {
        rollups: [[], ["Source"]],
        metrics: {
          Events: 1, FailedEvents: result === "host" || result === "not_run" ? 1 : 0, SlowEvents: source === "person" && delay > SLOW_EVENT_MS ? 1 : 0,
          EventDelayMs: result === "not_run" ? undefined : [delay, "Milliseconds"],
          EventHandledMs: result === "not_run" ? undefined : [Math.max(0, now - event.at), "Milliseconds"],
        },
      },
      { rollups: [["Kind"], ["Outcome"]], metrics: { EventsBy: 1 } },
    ],
  });
}

/**
 * An interaction our endpoint answered (not a PING): it failed its user when we answered 5xx, or past Discord's
 * INTERACTION_DEADLINE_MS from when it was made (`ageMs`, Discord's delay to us, plus `ackMs`, ours).
 */
export function recordInteraction(answer: { ageMs: number; ackMs: number; status: number }) {
  const failed = answer.status >= 500 || answer.ageMs + answer.ackMs >= INTERACTION_DEADLINE_MS;
  emit("interaction", {
    directives: [{ rollups: [[]], metrics: { Interactions: 1, FailedInteractions: failed ? 1 : 0, InteractionAckMs: [answer.ackMs, "Milliseconds"], InteractionAgeMs: [answer.ageMs, "Milliseconds"] } }],
  });
}

/** A handler's reply through an interaction's webhook that Discord did not know (10015): its ack never landed, or the token expired. */
export function recordUnknownWebhook() {
  emit("interaction_unknown_webhook", { directives: [{ rollups: [[]], metrics: { UnknownWebhooks: 1 } }] });
}

/**
 * How a bot's agent turn started (BotAgents.send): `started`; `budget`, refused for the bot's day of credit (its own,
 * unless many bots at once: camelRun's credit check); `platform_limit`, refused at one of camelRun's tenant limits (its
 * definitions, monthly cap or busy agents: ours); `refused`, camelRun refused the agent's configuration; `invalid`, the
 * bot asked for something it may not; `error`, anything else (camelRun or we failed). `platform_limit` and `error` are ours.
 */
export type TurnStart = "started" | "budget" | "platform_limit" | "refused" | "invalid" | "error";

export function recordTurnStart(result: TurnStart) {
  emit("agent_turn_start", {
    dimensions: { Outcome: result },
    directives: [
      { rollups: [[]], metrics: { TurnStarts: 1, FailedTurnStarts: result === "platform_limit" || result === "error" ? 1 : 0 } },
      { rollups: [["Outcome"]], metrics: { TurnStartsBy: 1 } },
    ],
  });
}

/**
 * How a bot's agent turn ended (src/app/turns.ts): `done`; `stopped` (its time or budget stopped it with an answer); or
 * its error's code: `budget` (the bot's day), `stopped` by its owner, `service` (camelRun's tenant cap: ours) or
 * `failed` (camelRun failed it, or it was lost: ours).
 */
export function recordTurnEnd(end: { phase: "done" | "error"; stopped?: string; error?: { code: string } }) {
  const outcome = end.phase === "done" ? end.stopped ? "stopped" : "done" : `error_${end.error?.code ?? "failed"}`;
  emit("agent_turn_end", {
    dimensions: { Outcome: outcome },
    directives: [
      { rollups: [[]], metrics: { TurnEnds: 1, FailedTurnEnds: outcome === "error_failed" || outcome === "error_service" ? 1 : 0 } },
      { rollups: [["Outcome"]], metrics: { TurnEndsBy: 1 } },
    ],
  });
}

/**
 * A watcher round (the heartbeat its alarm wants every 5 minutes), with the platform faults open and due to be told
 * (past their confirmation time), by severity: what pages the team (infra/terraform/slo.tf).
 */
export function recordWatcherRound(faults: { critical: number; warn: number }) {
  emit("ops_watcher_round", {
    directives: [{ rollups: [[]], metrics: { WatcherRounds: 1, CriticalFaults: faults.critical, WarnFaults: faults.warn } }],
  });
}

/** A smoke's result (src/ops/smoke.ts): after a deploy, or the periodic one (`trigger`). */
export function recordSmoke(trigger: "deploy" | "periodic", ok: boolean) {
  emit("smoke", { dimensions: { Trigger: trigger }, directives: [{ rollups: [["Trigger"]], metrics: { Smokes: 1, FailedSmokes: ok ? 0 : 1 } }] });
}

/** The capacity watcher's readings (src/ops/capacity.ts): each limit's share used, in percent. */
export function recordCapacity(readings: Array<{ limit: string; pct: number }>) {
  for (const { limit, pct } of readings) {
    emit("capacity", { dimensions: { Limit: limit }, directives: [{ rollups: [["Limit"]], metrics: { CapacityUsedPct: [Math.round(pct * 10) / 10, "Percent"] } }] });
  }
}
