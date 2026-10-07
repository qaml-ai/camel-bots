import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type BotEvent,
  type RuntimeBotEvent,
  type TestReport,
  type Files,
  digest,
  starter,
} from "./domain.ts";
import { compileFiles, type Artifact, hashText, engine } from "./engine.ts";
import { executeLocal } from "../runner/engine-local.ts";
export async function execute<E extends RuntimeBotEvent>(
  input: Files | Artifact,
  event: E,
  directory?: string,
  namespace = hashText("isolated-rehearsal-v1"),
  operation: "event" | "migrate" = "event",
) {
  if (process.env.NODE_ENV === "production")
    throw Error("Use the trusted runner rehearsal endpoint in production");
  const artifact =
    "runtime" in input
      ? (input as Artifact)
      : await compileFiles(input as Files);
  const temporary = !directory;
  directory ??= mkdtempSync(join(tmpdir(), "cw-test-"));
  try {
    if (process.platform === "linux") {
      const { GvisorExecutor } = await import("../runner/gvisor.ts");
      const executor = new GvisorExecutor(process.env.SANDBOX_IMAGE || "");
      executor.preflight();
      return await executor.execute(
        artifact,
        event,
        directory,
        namespace,
        operation,
      );
    }
    return await executeLocal(artifact, event, directory, namespace, operation);
  } finally {
    if (temporary) rmSync(directory, { recursive: true, force: true });
  }
}
export async function testFiles(
  files: Files,
  run: (
    artifact: Artifact,
    event: BotEvent,
    directory: string,
    namespace: string,
  ) => Promise<import("./domain.ts").Proposal> = execute,
  baseDirectory = tmpdir(),
): Promise<TestReport> {
  const cases: TestReport["cases"] = [];
  const directory = mkdtempSync(join(baseDirectory, "cw-rehearsal-"));
  let artifact: Artifact | undefined;
  try {
    artifact = await compileFiles(files);
    const event: BotEvent = {
      version: 1,
      kind: "discord.message",
      guildId: "1556799757756661770",
      id: "test-1",
      channelId: "general",
      author: "Miguel",
      text: "@bot hello",
      mentioned: true,
    };
    try {
      // A second reply does not establish persistence. Use a fixed storage
      // probe in its own namespace so stateless bots remain valid and the
      // report explicitly measures the runtime's native SQLite behavior.
      const probe = await compileFiles({
          ...starter(),
          "bot.js": `export function handle(event,storage){storage.sql.exec('INSERT OR IGNORE INTO counter(id,count) VALUES(1,0)');storage.sql.exec('UPDATE counter SET count=count+1 WHERE id=1');const count=storage.sql.exec('SELECT count FROM counter WHERE id=1').one().count;return {actions:[{type:'reply',text:String(count)}]};}`,
        }),
        probeDirectory = join(directory, "runtime-probe"),
        namespace = hashText("isolated-rehearsal-storage-proof-v1");
      mkdirSync(probeDirectory, { mode: 0o700 });
      const first = await run(probe, event, probeDirectory, namespace),
        second = await run(
          probe,
          { ...event, id: "storage-restart" },
          probeDirectory,
          namespace,
        );
      const passed =
        first.actions.length === 1 &&
        first.actions[0].text === "1" &&
        second.actions.length === 1 &&
        second.actions[0].text === "2";
      cases.push({
        name: "Keeps state across process restarts",
        passed,
        detail: passed
          ? "Native runtime SQLite probe persisted 1 → 2 across separate invocations; bot-specific storage behavior is not asserted."
          : "Native SQLite probe did not retain the incremented value across invocations",
      });
    } catch (e) {
      cases.push({
        name: "Keeps state across process restarts",
        passed: false,
        detail: (e as Error).message,
      });
    }
    for (const [name, ev] of [
      ["Replies to a mention", event],
      ["Replies on the next invocation", { ...event, id: "test-2" }],
      [
        "Ignores ordinary messages",
        { ...event, id: "test-3", mentioned: false },
      ],
    ] as const) {
      try {
        const result = await run(
          artifact,
          ev,
          directory,
          hashText("isolated-rehearsal-v1"),
        );
        const ok = ev.mentioned
          ? result.actions.length > 0
          : result.actions.length === 0;
        cases.push({
          name,
          passed: ok,
          detail: ok
            ? result.actions[0]?.text || "No reply sent"
            : "Unexpected reply behavior",
        });
      } catch (e) {
        cases.push({ name, passed: false, detail: (e as Error).message });
      }
    }
  } catch (e) {
    cases.push({
      name: "Compile Worker module",
      passed: false,
      detail: (e as Error).message,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  return {
    hash: digest(files),
    artifact,
    engine: engine.runtime,
    passed: cases.every((x) => x.passed),
    cases,
    at: new Date().toISOString(),
  };
}
