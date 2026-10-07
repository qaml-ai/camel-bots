import { build } from "esbuild";
import { posix } from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import { type Files, validateFiles, digest } from "./domain.ts";
export const engine = Object.freeze({
  runtime: "workerd@1.20261006.1",
  compatibilityDate: "2026-10-01",
  contract: "native-do-v2",
});
const Statement = z
  .string()
  .min(1)
  .max(2000)
  .refine((sql) => {
    // Deliberately narrow first migration grammar: no destructive statements,
    // comments, semicolon batching, PRAGMA, attachments or platform journal names.
    return (
      !/;|--|\/\*|\b__camel_|\b(?:DROP|DELETE|TRUNCATE|REPLACE|UPDATE|INSERT|ATTACH|DETACH|PRAGMA|VACUUM)\b/i.test(
        sql,
      ) &&
      /^(?:CREATE TABLE(?: IF NOT EXISTS)? [A-Za-z][A-Za-z0-9_]*\s*\(|CREATE (?:UNIQUE )?INDEX(?: IF NOT EXISTS)? [A-Za-z][A-Za-z0-9_]* ON [A-Za-z][A-Za-z0-9_]*\s*\(|ALTER TABLE [A-Za-z][A-Za-z0-9_]* ADD(?: COLUMN)? [A-Za-z][A-Za-z0-9_]*\s)/i.test(
        sql.trim(),
      )
    );
  }, "Unsupported or destructive migration; preserve data and request an explicit migration plan");
export const Migrations = z
  .array(
    z
      .object({
        version: z.number().int().min(1).max(30),
        statements: z.array(Statement).min(1).max(4),
      })
      .strict(),
  )
  .max(30)
  .superRefine((list, ctx) =>
    list.forEach((m, i) => {
      if (m.version !== i + 1)
        ctx.addIssue({
          code: "custom",
          message: "Migrations must be consecutive from version 1",
        });
    }),
  );
export type Migration = z.infer<typeof Migrations>[number] & { hash: string };
export const Artifact = z
  .object({
    runtime: z.literal(engine.runtime),
    compatibilityDate: z.literal(engine.compatibilityDate),
    contract: z.literal(engine.contract),
    code: z.string().max(32000),
    migrations: z
      .array(
        z
          .object({
            version: z.number().int(),
            statements: z.array(z.string()),
            hash: z.string().regex(/^[a-f0-9]{64}$/),
          })
          .strict(),
      )
      .max(30),
    hash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type Artifact = z.infer<typeof Artifact>;
export const hashText = (text: string) =>
  createHash("sha256").update(text).digest("hex");
export function artifactHash(artifact: Omit<Artifact, "hash">) {
  return hashText(
    JSON.stringify([
      artifact.runtime,
      artifact.compatibilityDate,
      artifact.contract,
      artifact.code,
      artifact.migrations,
    ]),
  );
}
export function verifyArtifact(input: unknown): Artifact {
  const a = Artifact.parse(input);
  const migrations = Migrations.parse(
    a.migrations.map(({ version, statements }) => ({ version, statements })),
  );
  if (
    a.hash !== artifactHash(a) ||
    migrations.some(
      (m, i) =>
        a.migrations[i].hash !==
        hashText(JSON.stringify([m.version, m.statements])),
    )
  )
    throw Error("Artifact verification failed");
  return a;
}
const compiled = new Map<string, { artifact: Artifact; bytes: number }>();
let compiledBytes = 0;
export async function compileFiles(
  input: Files,
  options: { reuse?: boolean } = {},
): Promise<Artifact> {
  // Snapshot validated source. The key includes every file and the pinned runtime
  // contract; callers receive copies so they cannot mutate the trusted cache.
  const files = validateFiles(input),
    key = hashText(JSON.stringify([engine, digest(files)]));
  const cached = options.reuse !== false ? compiled.get(key) : undefined;
  if (cached) {
    compiled.delete(key);
    compiled.set(key, cached);
    return structuredClone(cached.artifact);
  }
  const migrations = Migrations.parse(
    JSON.parse(files["migrations.json"] || "[]"),
  ).map((m) => ({
    ...m,
    hash: hashText(JSON.stringify([m.version, m.statements])),
  }));
  let code: string;
  try {
    const result = await build({
      stdin: {
        contents: files["bot.ts"] || files["bot.js"],
        sourcefile: files["bot.ts"] ? "bot.ts" : "bot.js",
        loader: files["bot.ts"] ? "ts" : "js",
      },
      bundle: true,
      write: false,
      format: "esm",
      platform: "neutral",
      target: "es2022",
      metafile: true,
      logLevel: "silent",
      plugins: [
        {
          name: "private-project-source",
          setup(build) {
            build.onResolve({ filter: /.*/ }, (args) => {
              const entry = args.kind === "entry-point";
              if (
                !entry &&
                (args.kind !== "import-statement" ||
                  (!args.path.startsWith("./") && !args.path.startsWith("../")))
              )
                return {
                  errors: [
                    {
                      text: "Only static relative project imports are allowed",
                    },
                  ],
                };
              const target = entry
                ? args.path
                : posix.normalize(
                    posix.join(posix.dirname(args.importer), args.path),
                  );
              if (
                target.startsWith("../") ||
                target.startsWith("/") ||
                target.includes("\\") ||
                !Object.hasOwn(files, target) ||
                !/\.(?:js|ts|json)$/.test(target)
              )
                return {
                  errors: [
                    {
                      text: "Import must name a file in the private project package",
                    },
                  ],
                };
              return { path: target, namespace: "private-project" };
            });
            build.onLoad(
              { filter: /.*/, namespace: "private-project" },
              (args) => ({
                contents: files[args.path],
                loader: args.path.endsWith(".ts")
                  ? "ts"
                  : args.path.endsWith(".json")
                    ? "json"
                    : "js",
              }),
            );
          },
        },
      ],
    });
    const output = Object.values(result.metafile!.outputs)[0];
    if (output.exports.length !== 1 || output.exports[0] !== "handle")
      throw Error("Export handle only");
    code = result.outputFiles[0].text;
    // Nonliteral dynamic imports do not invoke esbuild onResolve. Fail closed
    // rather than let generated code load builtin socket or runtime modules.
    if (/\bimport\s*(?:\(|\.)/.test(code))
      throw Error("Dynamic imports unsupported");
  } catch {
    throw Error(
      "Source rejected: export synchronous handle(event, storage); no SDK imports, Discord clients, Node APIs or dependencies",
    );
  }
  if (Buffer.byteLength(code) > 32000)
    throw Error("Compiled module exceeds 32 KB");
  const value = { ...engine, code, migrations };
  const artifact = { ...value, hash: artifactHash(value) };
  if (options.reuse !== false) {
    const bytes = Buffer.byteLength(JSON.stringify(artifact));
    if (bytes <= 4 * 1024 * 1024) {
      while (compiled.size >= 32 || compiledBytes + bytes > 4 * 1024 * 1024) {
        const oldest = compiled.keys().next().value;
        if (oldest === undefined) break;
        compiledBytes -= compiled.get(oldest)!.bytes;
        compiled.delete(oldest);
      }
      const old = compiled.get(key);
      if (old) compiledBytes -= old.bytes;
      compiled.set(key, { artifact: structuredClone(artifact), bytes });
      compiledBytes += bytes;
    }
  }
  return artifact;
}
