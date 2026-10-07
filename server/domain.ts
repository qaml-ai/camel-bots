import { z } from "zod";
import { createHash } from "node:crypto";
import {
  CapabilityEvent,
  CapabilityProposal,
  CommandManifest,
} from "./discord-capabilities.ts";
export const Event = z
  .object({
    version: z.literal(1),
    kind: z.literal("discord.message"),
    guildId: z.string().regex(/^\d{17,20}$/),
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    channelId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    author: z.string().max(80),
    text: z.string().max(4000),
    mentioned: z.boolean(),
  })
  .strict();
export const Proposal = z
  .object({
    actions: z
      .array(
        z
          .object({
            type: z.literal("reply"),
            text: z.string().min(1).max(1900),
          })
          .strict(),
      )
      .max(2),
  })
  .strict();
export const filesSchema = z.record(
  z
    .string()
    .regex(
      /^(?:bot\.(?:js|ts)|README\.md|bot\.json|migrations\.json|src\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*\.(?:js|ts|json))$/,
    ),
  z.string().max(16000),
);
export const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1).max(60),
    description: z.string().max(300),
    commands: CommandManifest.optional(),
  })
  .strict();
export type Proposal = z.infer<typeof Proposal>;
export type BotEvent = z.infer<typeof Event>;
// Explicit v1 compatibility: control/relay APIs keep their original schemas.
export const RuntimeEvent = z.union([Event, CapabilityEvent]);
export type RuntimeBotEvent = BotEvent | CapabilityEvent;
export function parseRuntimeProposal<E extends RuntimeBotEvent>(
  event: E,
  input: unknown,
): E extends BotEvent ? Proposal : CapabilityProposal {
  return (
    event.version === 2
      ? CapabilityProposal.parse(input)
      : Proposal.parse(input)
  ) as E extends BotEvent ? Proposal : CapabilityProposal;
}
export type Files = Record<string, string>;
export type SourceRelease = {
  release: string;
  manifestHash: string;
  packageHash: string;
  fileCount: number;
  totalBytes: number;
  sourceHash: string;
};
export type Version = {
  sourceRelease?: SourceRelease;
  id: string;
  createdAt: string;
  hash: string;
  files: Files;
  tests?: TestReport;
  artifact?: import("./engine.ts").Artifact;
  runnerImage?: string;
};
export type TestReport = {
  sourceRelease?: SourceRelease;
  artifact?: import("./engine.ts").Artifact;
  engine?: string;
  hash: string;
  passed: boolean;
  cases: { name: string; passed: boolean; detail: string }[];
  at: string;
};
export type ChatMessage = {
  role: "user" | "assistant" | "tool";
  text: string;
  at: string;
};
export type CommandSyncStatus = {
  state:
    "pending" | "ready" | "disabled" | "blocked" | "uncertain" | "not-required";
  releaseHash: string;
  bindings: number;
  reason: string;
};
export type Bot = {
  sourceVersions?: Record<string, number>;
  workspace?: {
    kind: "local" | "camelrun";
    tenant: string;
    volumeId: string;
    prefix: string;
    status: "ready" | "uncertain";
    agentId?: string;
  };
  sourceRelease?: SourceRelease;
  id: string;
  owner: string;
  name: string;
  files: Files;
  messages: ChatMessage[];
  versions: Version[];
  test?: TestReport;
  runtimeLogs?: { at: string; text: string }[];
  deploymentAttempt?: { version: string; state: "in-progress" | "uncertain" };
  deployment?: {
    version: string;
    machineId: string;
    state: string;
    app: string;
    volumeId: string;
    mode: "mock" | "live";
    commands?: CommandSyncStatus;
  };
  connector: {
    kind: "pending" | "byob" | "managed";
    applicationId?: string;
    guildId?: string;
    channelId?: string;
    secretReady: boolean;
  };
  updatedAt: string;
};
export const digest = (files: Files) =>
  createHash("sha256")
    .update(JSON.stringify(Object.entries(files).sort()))
    .digest("hex");
export function validateFiles(input: unknown): Files {
  const files = filesSchema.parse(input);
  if (
    (!files["bot.js"] && !files["bot.ts"]) ||
    (files["bot.js"] && files["bot.ts"]) ||
    !files["bot.json"]
  )
    throw new Error("Exactly one bot.js/bot.ts and bot.json are required");
  manifestSchema.parse(JSON.parse(files["bot.json"]));
  if (Buffer.byteLength(JSON.stringify(files)) > 24000)
    throw new Error("Source exceeds 24 KB");
  if (
    /(?:art_[A-Za-z0-9]{15,}|Bearer\s+[A-Za-z0-9._-]{20,}|[A-Za-z\d_-]{24,}\.[A-Za-z\d_-]{6}\.[A-Za-z\d_-]{25,})/.test(
      JSON.stringify(files),
    )
  )
    throw new Error("Source may contain a credential; remove it");
  return files;
}
export function starter(
  name = "Mochi",
  greeting = "Hey {author}! You are mention #{count}.",
): Files {
  return {
    "bot.js": `// The platform owns Discord credentials, Gateway and REST. This module gets one normalized event and revocable synchronous native DO SQL.\nexport function handle(event, storage) {\n  if (!event.mentioned) return {actions: []};\n  storage.sql.exec('INSERT OR IGNORE INTO counter(id,count) VALUES(1,0)');\n  storage.sql.exec('UPDATE counter SET count=count+1 WHERE id=1');\n  const count = storage.sql.exec('SELECT count FROM counter WHERE id=1').one().count;\n  const text = ${JSON.stringify(greeting)}.replaceAll('{author}', event.author).replaceAll('{count}', String(count));\n  return {actions: [event.version === 2 ? {type: 'reply', response: {text}} : {type: 'reply', text}]};\n}\n`,
    "migrations.json": JSON.stringify(
      [
        {
          version: 1,
          statements: [
            "CREATE TABLE counter(id INTEGER PRIMARY KEY, count INTEGER NOT NULL)",
          ],
        },
      ],
      null,
      2,
    ),
    "bot.json": JSON.stringify(
      {
        schemaVersion: 1,
        name,
        description: "A friendly mention reply with a persistent counter.",
      },
      null,
      2,
    ),
    "README.md":
      "# " +
      name +
      "\nReplies when mentioned. Counter survives restarts and code releases.\n\nexport handle(event, storage) returns { actions }; storage.sql and transactionSync use native DO SQLite through an invocation-scoped capability; cursors and methods expire when handle returns. Async/KV methods are unsupported. The platform owns Discord connections and credentials. Reply actions can only target the incoming channel. State schema version: 1.\n",
  };
}
