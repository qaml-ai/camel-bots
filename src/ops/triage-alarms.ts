import { CloudWatchClient, DescribeAlarmHistoryCommand, DescribeAlarmsCommand } from "@aws-sdk/client-cloudwatch";

/**
 * CloudWatch's alarms, for the triage tools (src/ops/triage.ts, docs/operations/triage-agent.md "AWS alarms"): read
 * on each tick with the task's own role, in the task's region. Reading is all it does.
 * - DescribeAlarms, by name prefix: each alarm's name, its state now, when that state began (StateUpdatedTimestamp),
 *   AWS's reason for it and the description we gave it.
 * - DescribeAlarmHistory, for one alarm since a time: each change of its state, oldest first, so one that went to
 *   ALARM and back between two ticks is still seen.
 */
export interface Alarm {
  name: string;
  state: string;
  /** When its state last changed. */
  updatedAt: Date;
  reason?: string;
  description?: string;
}
/** One change of an alarm's state, as its history has it. */
export interface AlarmChange {
  name: string;
  at: Date;
  /** The state it went to (ALARM, OK, INSUFFICIENT_DATA), and from. */
  to: string;
  from?: string;
  reason?: string;
}
/** One page of the alarms whose names start with `prefix`; `next` when there are more. */
export type AlarmLister = (prefix: string, next?: string) => Promise<{ alarms: Alarm[]; next?: string }>;
/** One page of `name`'s state changes since `since`, oldest first; `next` when there are more. */
export type AlarmHistory = (name: string, since: Date, next?: string) => Promise<{ changes: AlarmChange[]; next?: string }>;

/** A history item's change: from its data (JSON, as CloudWatch writes it), else from its summary ("Alarm updated from OK to ALARM"). */
export function changeOf(item: { AlarmName?: string; Timestamp?: Date; HistoryData?: string; HistorySummary?: string }): AlarmChange | null {
  if (!item.AlarmName || !item.Timestamp) return null;
  let data: { oldState?: { stateValue?: unknown }; newState?: { stateValue?: unknown; stateReason?: unknown } } = {};
  try { data = JSON.parse(item.HistoryData ?? "{}"); } catch {}
  const summary = /from (\w+) to (\w+)/.exec(item.HistorySummary ?? "");
  const to = typeof data.newState?.stateValue === "string" ? data.newState.stateValue : summary?.[2];
  const from = typeof data.oldState?.stateValue === "string" ? data.oldState.stateValue : summary?.[1];
  if (!to) return null;
  return { name: item.AlarmName, at: item.Timestamp, to, ...(from ? { from } : {}), ...(typeof data.newState?.stateReason === "string" ? { reason: data.newState.stateReason } : {}) };
}

export function cloudWatch(client = new CloudWatchClient({})): { list: AlarmLister; history: AlarmHistory } {
  return {
    list: async (prefix, next) => {
      const page = await client.send(new DescribeAlarmsCommand({ AlarmNamePrefix: prefix, AlarmTypes: ["MetricAlarm", "CompositeAlarm"], MaxRecords: 100, ...(next ? { NextToken: next } : {}) }), { abortSignal: AbortSignal.timeout(10_000) });
      const alarms = [...page.MetricAlarms ?? [], ...page.CompositeAlarms ?? []].flatMap(alarm => alarm.AlarmName && alarm.StateValue && alarm.StateUpdatedTimestamp ? [{
        name: alarm.AlarmName, state: alarm.StateValue, updatedAt: alarm.StateUpdatedTimestamp,
        ...(alarm.StateReason ? { reason: alarm.StateReason } : {}), ...(alarm.AlarmDescription ? { description: alarm.AlarmDescription } : {}),
      }] : []);
      return { alarms, ...(page.NextToken ? { next: page.NextToken } : {}) };
    },
    history: async (name, since, next) => {
      const page = await client.send(new DescribeAlarmHistoryCommand({
        AlarmName: name, AlarmTypes: ["MetricAlarm", "CompositeAlarm"], HistoryItemType: "StateUpdate", StartDate: since, ScanBy: "TimestampAscending", MaxRecords: 100, ...(next ? { NextToken: next } : {}),
      }), { abortSignal: AbortSignal.timeout(10_000) });
      return { changes: (page.AlarmHistoryItems ?? []).flatMap(item => changeOf(item) ?? []), ...(page.NextToken ? { next: page.NextToken } : {}) };
    },
  };
}
