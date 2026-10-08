// A camel-bots node from its environment (README, "Run locally"). SIGTERM or SIGINT drains it: no new work, running
// events finish, every bot is snapshotted and released, then it leaves the cluster.
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import { S3Client } from "@aws-sdk/client-s3";
import { FsObjectStore, S3ObjectStore } from "../storage/index.ts";
import { createNode } from "./node.ts";

const env = process.env;
const required = (name: string) => {
  const value = env[name];
  if (!value) throw new Error(`Set ${name} (see the README's "Run locally")`);
  return value;
};

/** DISCORD_SHARDS: "none", "all" (default), or "<ids>/<total>", e.g. "0,1/4". */
function shards(value = "all") {
  if (value === "none") return false as const;
  if (value === "all") return {};
  const match = /^([\d,]+)\/(\d+)$/.exec(value);
  if (!match) throw new Error(`DISCORD_SHARDS is "none", "all" or "<ids>/<total>", not "${value}"`);
  return { shardIds: match[1].split(",").map(Number), totalShards: Number(match[2]) };
}

const dir = resolve(env.DATA_DIR ?? "data");
const node = await createNode({
  node: env.NODE_NAME ?? hostname(),
  database: required("DATABASE_URL"),
  dir: join(dir, "bots"),
  objects: env.S3_BUCKET ? new S3ObjectStore(new S3Client({}), { bucket: env.S3_BUCKET, prefix: env.S3_PREFIX ?? "snapshots/" }) : new FsObjectStore(join(dir, "objects")),
  port: Number(env.PORT ?? 8080),
  host: env.HOST ?? "0.0.0.0",
  ...(env.INTERNAL_URL ? { internalUrl: env.INTERNAL_URL } : {}),
  internalSecret: required("INTERNAL_SECRET"),
  discord: {
    token: required("DISCORD_TOKEN"), applicationId: required("DISCORD_APPLICATION_ID"), publicKey: required("DISCORD_PUBLIC_KEY"),
    ...(env.DISCORD_API_BASE ? { apiBase: env.DISCORD_API_BASE } : {}),
    gateway: shards(env.DISCORD_SHARDS),
  },
  camelRun: { url: env.CAMELRUN_URL ?? "https://run.camelai.com", apiKey: required("CAMELRUN_API_KEY"), dailyUsd: Number(env.AI_DAILY_USD ?? 1), ...(env.BUILDER_MODEL ? { builderModel: env.BUILDER_MODEL } : {}) },
  // The web app's API, when PUBLIC_URL is set.
  ...(env.PUBLIC_URL ? { web: { publicUrl: env.PUBLIC_URL, clientSecret: required("DISCORD_CLIENT_SECRET"), sessionSecret: required("SESSION_SECRET") } } : {}),
});
console.log(JSON.stringify({ type: "listening", node: node.node, url: node.url }));

let draining = false;
for (const signal of ["SIGTERM", "SIGINT"] as const) {
  process.on(signal, () => {
    if (draining) return;
    draining = true;
    console.log(JSON.stringify({ type: "draining", signal }));
    node.drain().then(() => process.exit(0), error => {
      console.error(JSON.stringify({ type: "drain_failed", error: (error as Error).message }));
      process.exit(1);
    });
  });
}
