/** Real camelRun server + deterministic local model, following camelrun-real.test.ts. */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { once } from "node:events";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import type { TestContext } from "node:test";

export const FIXTURE_TOKEN = "shared-agents-fixture-operator-token";
export const FIXTURE_TENANT = "shared-agents-fixture";
export const until = async <T>(read: () => Promise<T>, ready: (value: T) => boolean, what: string): Promise<T> => {
  const deadline = Date.now() + 30_000;
  for (;;) {
    const value = await read();
    if (ready(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
};

export async function listen(t: TestContext, handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const server = createServer(handler);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); });
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

export async function testRuntime(t: TestContext, checkout: string, model: string, toolsUrl: string) {
  const database = process.env.TEST_DATABASE_URL ?? "postgres://postgres:test@127.0.0.1:55432/postgres";
  if (!["127.0.0.1", "localhost", "[::1]"].includes(new URL(database).hostname)) throw new Error("Prototype tests require loopback Postgres");
  const admin = new pg.Client({ connectionString: database, connectionTimeoutMillis: 5_000 });
  await admin.connect();
  const schema = `shared_agents_${randomBytes(8).toString("hex")}`;
  await admin.query(`create schema ${schema}`);
  const root = await mkdtemp(join(tmpdir(), "shared-agents-"));
  let stopRuntime = async () => {};
  t.after(async () => {
    await stopRuntime();
    await admin.query(`drop schema ${schema} cascade`);
    await admin.end();
    await rm(root, { recursive: true, force: true });
  });
  const dbUrl = new URL(database);
  dbUrl.searchParams.set("options", `-c search_path=${schema}`);
  await writeFile(join(root, "tenants.json"), JSON.stringify({ tenants: {
    [FIXTURE_TENANT]: { tokenSha256: createHash("sha256").update(FIXTURE_TOKEN).digest("hex"), apiKeys: { openrouter: "fixture-model-key" } },
  } }));
  const child = spawn(process.execPath, ["--experimental-strip-types", "--disable-warning=ExperimentalWarning", join(checkout, "src/server.ts")], {
    cwd: checkout, env: {
      PATH: process.env.PATH, HOME: root, AGENT_DATA_DIR: root, AGENT_DATABASE_URL: dbUrl.toString(), PORT: "0", HOST: "127.0.0.1",
      AGENT_TENANTS_FILE: join(root, "tenants.json"), AGENT_SESSION_SECRET: "shared-agents-test-session-secret-32-chars",
      AGENT_SECRETS_KEY: randomBytes(32).toString("hex"), AGENT_PROVIDER: "openrouter", AGENT_MODEL: "openai/gpt-4.1",
      AGENT_BASE_URL: model, AGENT_OUTBOUND_ALLOW_ORIGINS: new URL(toolsUrl).origin,
      AGENT_OUTBOUND_ALLOW_HTTP: "true", AGENT_OUTBOUND_ALLOW_CIDRS: "127.0.0.0/8",
      ...(process.env.AGENT_V8_EXEC ? { AGENT_V8_EXEC: process.env.AGENT_V8_EXEC } : {}),
    }, stdio: ["ignore", "pipe", "pipe"],
  });
  stopRuntime = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const closed = once(child, "close");
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
      await closed;
      clearTimeout(force);
    }
  };
  const url = await new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Test camelRun did not start")), 30_000);
    let lines = "";
    child.stdout.on("data", chunk => {
      lines += String(chunk);
      const completed = lines.split("\n");
      lines = completed.pop()!;
      for (const line of completed) {
        try {
          const port = JSON.parse(line)?.address?.port;
          if (port) { clearTimeout(timer); resolve(`http://127.0.0.1:${port}`); }
        } catch { /* only structured startup output is needed */ }
      }
    });
    // Only the exception header, never server config, environment, or request logs.
    let exception = "";
    child.stderr.on("data", chunk => {
      exception ||= String(chunk).split("\n").find(line => /^(Error|TypeError|SyntaxError|ReferenceError)( \[\w+\])?:/.test(line)) ?? "";
    });
    child.once("exit", code => { clearTimeout(timer); reject(new Error(`Test camelRun exited (${code}): ${exception}`)); });
  });
  return { url, apiKey: FIXTURE_TOKEN };
}
