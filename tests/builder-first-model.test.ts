// Each person's first camel-builder messages on a faster model (BUILDER_FIRST_MODEL, Builder.turnModel): counted from
// builder_daily (every message admit let through, from the web, DMs and the ChatGPT app), then the agent's own model.
// The DM and ChatGPT app paths sending it are in tests/builder-dm.test.ts and tests/mcp.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Builder } from "../src/api/builder.ts";

const FIRST = "openrouter/deepseek/deepseek-v4.1-flash-1017:nitro";

/** A Builder whose database answers `sent` for the owner's count of messages (or fails), recording each query. */
const builder = (first: { model: string; messages: number } | undefined, sent: number | Error) => {
  const queries: Array<{ sql: string; params: unknown[] }> = [];
  const db = {
    query: async (sql: string, params: unknown[]) => {
      queries.push({ sql, params });
      if (sent instanceof Error) throw sent;
      return { rows: [{ n: sent }], rowCount: 1 };
    },
  };
  const made = new Builder({
    db: db as never, auth: null as never, credits: null as never, bots: null as never,
    camelRun: { url: "http://127.0.0.1:9", apiKey: "camelrun-key" }, publicUrl: "https://bots.camelai.com",
    model: "openrouter/deepseek/deepseek-v4.1-flash", ...(first ? { first } : {}),
  });
  return { made, queries };
};

/** What `run` logs with console.log and console.error, parsed. */
async function logged<T>(run: () => Promise<T>): Promise<{ result: T; lines: any[] }> {
  const { log, error } = console;
  const lines: any[] = [];
  console.log = console.error = (line: string) => void lines.push(JSON.parse(line));
  try { return { result: await run(), lines }; }
  finally { console.log = log; console.error = error; }
}

test("a person's first BUILDER_FIRST_MESSAGES messages go to BUILDER_FIRST_MODEL, then to the agent's own model, logged with where they came from", async () => {
  for (const [sent, model] of [[0, FIRST], [9, FIRST], [10, undefined], [250, undefined]] as const) {
    const { made, queries } = builder({ model: FIRST, messages: 10 }, sent);
    const { result, lines } = await logged(() => made.turnModel("u_1", "web"));
    assert.equal(result, model, `after ${sent} messages`);
    assert.deepEqual(queries[0]!.params, ["u_1"]);
    assert.match(queries[0]!.sql, /sum\(messages\).*builder_daily/s);
    assert.deepEqual(lines, [{ type: "builder_turn_model", owner: "u_1", via: "web", sent, model: model ?? "openrouter/deepseek/deepseek-v4.1-flash", first: !!model }]);
  }
});

test("without BUILDER_FIRST_MODEL nothing is read, and a count that can't be read is the agent's model", async () => {
  const off = builder(undefined, 0);
  assert.equal(await off.made.turnModel("u_1", "dm"), undefined);
  assert.equal(off.queries.length, 0);
  const failing = builder({ model: FIRST, messages: 10 }, new Error("connection reset"));
  const { result, lines } = await logged(() => failing.made.turnModel("u_1", "mcp"));
  assert.equal(result, undefined);
  assert.equal(lines[0].type, "builder_turn_model_failed");
});
