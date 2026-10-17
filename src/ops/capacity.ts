import { CloudWatchClient, GetMetricDataCommand, type MetricDataQuery } from "@aws-sdk/client-cloudwatch";
import { DescribeDBInstancesCommand, RDSClient } from "@aws-sdk/client-rds";

/**
 * The capacity watcher (docs/operations/slos.md, "Capacity"): every known limit with its share used, in one table the
 * watcher keeps in ops_state ('capacity'), shows in `scripts/ops.ts capacity` and publishes as CapacityUsedPct{Limit}.
 * Each round it reads what lives outside Postgres here: from CloudWatch, the databases' memory (against their class's,
 * from RDS) and CPU, and the services' CPU and memory; from Discord, the shared app's gateway identifies and guilds per
 * shard. camelRun's spend and busy agents and the shared app's reach come from what the watcher reads already
 * (src/ops/watcher.ts `capacityTable`).
 */
export interface CapacityReading {
  /** A stable name: the metric's Limit dimension and the finding's key. */
  limit: string;
  /** What it is, for people. */
  label: string;
  used: number;
  max: number;
  unit: string;
  /** used / max, 0 to 1 (more when over). */
  share: number;
}

/** Where the watcher looks: Postgres instances and ECS services. */
export interface CapacityTargets {
  databases: string[];
  services: Array<{ cluster: string; service: string }>;
}

/**
 * `CAPACITY_DATABASES` ("id,id": RDS instance identifiers) and `CAPACITY_SERVICES` ("cluster/service,..."), as
 * infra/terraform/ecs.tf sets them; a malformed entry is skipped.
 */
export function capacityTargets(env: Record<string, string | undefined>): CapacityTargets {
  const list = (value: string | undefined) => (value ?? "").split(",").map(entry => entry.trim()).filter(Boolean);
  return {
    databases: list(env.CAPACITY_DATABASES).filter(id => /^[A-Za-z][A-Za-z0-9-]{0,62}$/.test(id)),
    services: list(env.CAPACITY_SERVICES).flatMap(entry => {
      const match = /^([\w-]{1,255})\/([\w-]{1,255})$/.exec(entry);
      return match ? [{ cluster: match[1]!, service: match[2]! }] : [];
    }),
  };
}

const MIB = 1024 * 1024;

/**
 * Memory in GiB of the RDS classes we run or may move to (CloudWatch publishes what is free, not the total): by size
 * within a family. A class not listed has no memory reading (its CPU is still read).
 */
const CLASS_GIB: Record<string, Record<string, number>> = {
  t: { micro: 1, small: 2, medium: 4, large: 8, xlarge: 16, "2xlarge": 32 },
  m: { large: 8, xlarge: 16, "2xlarge": 32, "4xlarge": 64, "8xlarge": 128 },
  r: { large: 16, xlarge: 32, "2xlarge": 64, "4xlarge": 128, "8xlarge": 256 },
};

/** An RDS class's memory in MiB (db.t4g.large: 8192), or null when it isn't one CLASS_GIB knows. */
export function classMemoryMiB(instanceClass: string): number | null {
  const match = /^db\.([tmr])\d+[a-z]*\.(\w+)$/.exec(instanceClass);
  const gib = match ? CLASS_GIB[match[1]!]?.[match[2]!] : undefined;
  return gib ? gib * 1024 : null;
}

/** Each database's class, from RDS (one call): so a class change needs no configuration change here. */
export async function databaseClasses(ids: string[], client: Pick<RDSClient, "send"> = new RDSClient({})): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const page = await client.send(new DescribeDBInstancesCommand({ Filters: [{ Name: "db-instance-id", Values: ids }] }), { abortSignal: AbortSignal.timeout(10_000) });
  return new Map((page.DBInstances ?? []).flatMap(instance => instance.DBInstanceIdentifier && instance.DBInstanceClass ? [[instance.DBInstanceIdentifier, instance.DBInstanceClass] as [string, string]] : []));
}
/** A limit name from an AWS name: lower case, `_` for anything else. */
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");

/**
 * The CloudWatch readings over the last 15 minutes, in one GetMetricData call: each database's memory used (its least
 * FreeableMemory against its class's memory, `classes` from `databaseClasses`) and CPU (the 15 minutes' average), each
 * service's CPU (average) and memory (most) of its reservation. A metric with no datapoint is left out.
 */
export async function readCloudWatch(targets: CapacityTargets, classes: Map<string, string>, client: Pick<CloudWatchClient, "send"> = new CloudWatchClient({}), now = new Date()): Promise<CapacityReading[]> {
  const queries: MetricDataQuery[] = [];
  const meta = new Map<string, { limit: string; label: string; toReading: (value: number) => Pick<CapacityReading, "used" | "max" | "unit"> }>();
  const add = (id: string, namespace: string, metric: string, dimensions: Record<string, string>, stat: string, info: NonNullable<ReturnType<typeof meta.get>>) => {
    queries.push({
      Id: id, ReturnData: true,
      MetricStat: { Metric: { Namespace: namespace, MetricName: metric, Dimensions: Object.entries(dimensions).map(([Name, Value]) => ({ Name, Value })) }, Period: 900, Stat: stat },
    });
    meta.set(id, info);
  };
  targets.databases.forEach((id, i) => {
    const instanceClass = classes.get(id);
    const memoryMiB = instanceClass ? classMemoryMiB(instanceClass) : null;
    if (memoryMiB) {
      add(`db_mem_${i}`, "AWS/RDS", "FreeableMemory", { DBInstanceIdentifier: id }, "Minimum", {
        limit: `rds_memory_${slug(id)}`, label: `Postgres ${id} memory (${instanceClass})`,
        toReading: free => ({ used: Math.round(memoryMiB - free / MIB), max: memoryMiB, unit: "MiB" }),
      });
    }
    add(`db_cpu_${i}`, "AWS/RDS", "CPUUtilization", { DBInstanceIdentifier: id }, "Average", {
      limit: `rds_cpu_${slug(id)}`, label: `Postgres ${id} CPU`, toReading: pct => ({ used: Math.round(pct * 10) / 10, max: 100, unit: "%" }),
    });
  });
  targets.services.forEach((service, i) => {
    const dimensions = { ClusterName: service.cluster, ServiceName: service.service };
    add(`svc_cpu_${i}`, "AWS/ECS", "CPUUtilization", dimensions, "Average", {
      limit: `ecs_cpu_${slug(service.service)}`, label: `ECS ${service.service} CPU`, toReading: pct => ({ used: Math.round(pct * 10) / 10, max: 100, unit: "%" }),
    });
    add(`svc_mem_${i}`, "AWS/ECS", "MemoryUtilization", dimensions, "Maximum", {
      limit: `ecs_memory_${slug(service.service)}`, label: `ECS ${service.service} memory`, toReading: pct => ({ used: Math.round(pct * 10) / 10, max: 100, unit: "%" }),
    });
  });
  if (!queries.length) return [];
  const page = await client.send(new GetMetricDataCommand({
    MetricDataQueries: queries, StartTime: new Date(now.getTime() - 30 * 60_000), EndTime: now, ScanBy: "TimestampDescending",
  }), { abortSignal: AbortSignal.timeout(10_000) });
  return (page.MetricDataResults ?? []).flatMap(result => {
    const info = result.Id ? meta.get(result.Id) : undefined;
    const value = result.Values?.[0];
    if (!info || typeof value !== "number") return [];
    const reading = info.toReading(value);
    return [{ limit: info.limit, label: info.label, ...reading, share: reading.max > 0 ? reading.used / reading.max : 0 }];
  });
}

/** Discord shards a guild count past this, and makes an app reshard. */
export const GUILDS_PER_SHARD = 2_500;

/**
 * The shared app's gateway (GET /gateway/bot): the identifies used of the day's (an app that runs out has its token
 * reset), and its guilds against what its shards can hold (Discord's recommended count, GUILDS_PER_SHARD each).
 */
export function discordReadings(info: { shards: number; session_start_limit: { total: number; remaining: number } }, guilds: number | null): CapacityReading[] {
  const { total, remaining } = info.session_start_limit;
  const readings: CapacityReading[] = [];
  if (total > 0) readings.push({ limit: "discord_identifies", label: "Discord gateway identifies today", used: total - remaining, max: total, unit: "identifies", share: (total - remaining) / total });
  if (guilds !== null && info.shards > 0) {
    const max = info.shards * GUILDS_PER_SHARD;
    readings.push({ limit: "discord_shard_guilds", label: "Shared app guilds per shard", used: guilds, max, unit: "guilds", share: guilds / max });
  }
  return readings;
}
