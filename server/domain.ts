import { z } from "zod";
import { createHash } from "node:crypto";
export const Event = z
  .object({
    id: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    channelId: z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/),
    author: z.string().max(80),
    text: z.string().max(4000),
    mentioned: z.boolean(),
  })
  .strict();
export const Proposal = z
  .object({
    state: z.record(z.string().max(100), z.json()),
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
  z.string().regex(/^(bot\.js|README\.md|bot\.json)$/),
  z.string().max(16000),
);
export const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    name: z.string().min(1).max(60),
    description: z.string().max(300),
  })
  .strict();
export type BotEvent = z.infer<typeof Event>;
export type Files = Record<string, string>;
export type Version = {
  id: string;
  createdAt: string;
  hash: string;
  files: Files;
  tests?: TestReport;
  runnerImage?: string;
};
export type TestReport = {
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
export type Bot = {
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
  };
  connector: {
    kind: "pending" | "byob" | "managed";
    applicationId?: string;
    guildId?: string;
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
  if (!files["bot.js"] || !files["bot.json"])
    throw new Error("bot.js and bot.json are required");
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
    "bot.js": `// Persistent state is scoped to this bot. No tokens or network access here.\nfunction handle(event, state) {\n  if (!event.mentioned) return { state, actions: [] };\n  const count = Number(state.count || 0) + 1;\n  const text = ${JSON.stringify(greeting)}.replaceAll('{author}', event.author).replaceAll('{count}', String(count));\n  return { state: { ...state, count }, actions: [{ type: 'reply', text }] };\n}\n`,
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
      "\nReplies when mentioned. Counter survives restarts and code releases.\n\nhandle(event, state) returns { state, actions }. Reply actions can only target the incoming channel. State schema version: 1.\n",
  };
}
