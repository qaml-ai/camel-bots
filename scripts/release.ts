// Bundle a bot from a folder, store it as a new version and release it through a running node (README, "Run locally").
//
//   node --experimental-strip-types scripts/release.ts examples/counter-bot --bot counter \
//     [--entry bot.ts] [--name counter --guild <guild id> --channel <channel id>]
//
// DATABASE_URL and INTERNAL_SECRET as the node's; NODE_URL is the node's server (default http://127.0.0.1:8080).
// --name is its slash command (default the bot id); --guild binds it to that guild (and --channel, repeatable, to
// channels there) before releasing, which registers its commands there.
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { parseArgs } from "node:util";
import pg from "pg";
import { S3Client } from "@aws-sdk/client-s3";
import { bundleBot, workerdExec } from "../src/runtime/index.ts";
import { INTERNAL_SECRET_HEADER, migrate, Versions } from "../src/app/index.ts";
import { S3ObjectStore } from "../src/storage/index.ts";

const { positionals: [folder], values } = parseArgs({
  allowPositionals: true,
  options: { bot: { type: "string" }, entry: { type: "string", default: "bot.ts" }, name: { type: "string" }, guild: { type: "string" }, channel: { type: "string", multiple: true } },
});
if (!folder || !values.bot) throw new Error("Usage: scripts/release.ts <folder> --bot <id> [--entry bot.ts] [--name <name> --guild <id> --channel <id>]");
const env = process.env;
if (!env.DATABASE_URL || !env.INTERNAL_SECRET) throw new Error("Set DATABASE_URL and INTERNAL_SECRET, as the node has them");
const nodeUrl = env.NODE_URL ?? "http://127.0.0.1:8080";

const files: Record<string, string> = {};
for (const entry of await readdir(folder, { recursive: true, withFileTypes: true })) {
  const path = join(entry.parentPath, entry.name);
  if (entry.isFile() && /\.(m?[tj]s|json)$/.test(entry.name) && !path.includes("node_modules")) files[relative(folder, path)] = await readFile(path, "utf8");
}
const { script, sourceMap, manifest, handlers } = await bundleBot(files, values.entry!);
workerdExec().close();

const db = new pg.Pool({ connectionString: env.DATABASE_URL });
await migrate(db);
// The node's S3-compatible object store (R2, MinIO, ...), when it has one (src/app/main.ts objectStoreFromEnv).
const objects = env.OBJECT_STORE_BUCKET && env.OBJECT_STORE_ENDPOINT
  ? new S3ObjectStore(new S3Client({
    region: env.OBJECT_STORE_REGION?.trim() || "auto", endpoint: env.OBJECT_STORE_ENDPOINT.trim(), forcePathStyle: true,
    credentials: { accessKeyId: env.OBJECT_STORE_ACCESS_KEY_ID ?? "", secretAccessKey: env.OBJECT_STORE_SECRET_ACCESS_KEY ?? "" },
  }), { bucket: env.OBJECT_STORE_BUCKET.trim(), prefix: env.OBJECT_STORE_PREFIX ?? "snapshots/" })
  : undefined;
// Its source stays in the folder: a bot's recorded sources are its camelRun project's (the builder's), which this has none of.
const version = await new Versions(db, { ...(objects ? { objects } : {}), s3Only: env.BOT_VERSIONS_S3_ONLY === "true" }).create(values.bot, script, manifest, { handlers, sourceMap });
await db.end();
console.log(`stored ${values.bot} v${version.version} (${script.length} bytes, ${manifest.commands?.length ?? 0} commands, ${manifest.schedules?.length ?? 0} schedules)`);

const internal = async (path: string, body: unknown) => {
  const response = await fetch(new URL(path, nodeUrl), { method: "POST", headers: { "content-type": "application/json", [INTERNAL_SECRET_HEADER]: env.INTERNAL_SECRET! }, body: JSON.stringify(body) });
  if (!response.ok) throw new Error(`${path}: ${response.status} ${await response.text()}`);
};
// Its Discord profile (the slash command it gets), and its guild and channels when given.
await internal("/internal/bind", { profile: { id: values.bot, name: values.name ?? values.bot }, ...(values.guild ? { guild: values.guild, channels: values.channel ?? [] } : {}) });
if (values.guild) console.log(`bound to guild ${values.guild}`);
await internal("/internal/release", { bot: values.bot, version: version.version });
console.log(`released ${values.bot} v${version.version}`);
