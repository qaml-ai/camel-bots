import { CloudWatchClient, DescribeAlarmsCommand } from "@aws-sdk/client-cloudwatch";

/**
 * CloudWatch's alarms, for the triage tools (src/ops/triage.ts, docs/operations/triage-agent.md "AWS alarms"): read
 * on each tick with DescribeAlarms, by name prefix, with the task's own role (cloudwatch:DescribeAlarms) in the
 * task's region. Reading is all it does. What a page holds: each alarm's name, its state now, when that state began
 * (StateUpdatedTimestamp), AWS's reason for it and the description we gave it.
 */
export interface Alarm {
  name: string;
  state: string;
  /** When its state last changed. */
  updatedAt: Date;
  reason?: string;
  description?: string;
}
/** One page of the alarms whose names start with `prefix`; `next` when there are more. */
export type AlarmLister = (prefix: string, next?: string) => Promise<{ alarms: Alarm[]; next?: string }>;

export function cloudWatchAlarms(client = new CloudWatchClient({})): AlarmLister {
  return async (prefix, next) => {
    const page = await client.send(new DescribeAlarmsCommand({ AlarmNamePrefix: prefix, AlarmTypes: ["MetricAlarm", "CompositeAlarm"], MaxRecords: 100, ...(next ? { NextToken: next } : {}) }), { abortSignal: AbortSignal.timeout(10_000) });
    const alarms = [...page.MetricAlarms ?? [], ...page.CompositeAlarms ?? []].flatMap(alarm => alarm.AlarmName && alarm.StateValue && alarm.StateUpdatedTimestamp ? [{
      name: alarm.AlarmName, state: alarm.StateValue, updatedAt: alarm.StateUpdatedTimestamp,
      ...(alarm.StateReason ? { reason: alarm.StateReason } : {}), ...(alarm.AlarmDescription ? { description: alarm.AlarmDescription } : {}),
    }] : []);
    return { alarms, ...(page.NextToken ? { next: page.NextToken } : {}) };
  };
}
