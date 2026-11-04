import assert from "node:assert/strict";
import { test } from "node:test";
import { createContext, runInContext } from "node:vm";
import { botUiClientSource, generateBotUiTypes } from "../src/runtime/ui-client.ts";

const appOrigin = "https://bots.camelai.com", nonce = "0123456789abcdef0123456789abcdef";
const context = { bot: { id: "bot", name: "Counter" }, user: { id: "owner", name: "Owner", isOwner: true }, guild: { id: "guild", name: "Book Club" }, preview: true, methods: ["increment"] };
const plain = (value: unknown) => JSON.parse(JSON.stringify(value));

function client(hash = `#nonce=${nonce}`) {
  const events = new Map<string, Set<(event: unknown) => void>>();
  const timers = new Map<number, () => void>();
  const messages: unknown[] = [], readyMessages: unknown[] = [];
  let timer = 0, closed = false;
  const parent = { postMessage: (data: unknown, origin: string) => readyMessages.push({ data: plain(data), origin }) };
  const window = {
    addEventListener: (name: string, handler: (event: unknown) => void) => { const listeners = events.get(name) ?? new Set(); listeners.add(handler); events.set(name, listeners); },
    removeEventListener: (name: string, handler: (event: unknown) => void) => events.get(name)?.delete(handler),
  };
  const port = {
    onmessage: null as null | ((event: { data: unknown }) => void), onmessageerror: null as null | (() => void),
    start() {}, close() { closed = true; }, postMessage(data: unknown) { messages.push(plain(data)); },
  };
  const realm = createContext({ window, parent, location: { hash }, URLSearchParams, TextEncoder,
    setTimeout: (fn: () => void) => { timers.set(++timer, fn); return timer; }, clearTimeout: (id: number) => timers.delete(id),
  });
  // This runs only the platform client, never a bot's source. Structured-cloned event payloads belong to the iframe realm.
  runInContext(`${botUiClientSource(appOrigin, ["increment"]).replace(/export const /g, "const ")}\nglobalThis.client = { bot, ready }; ready.catch(() => {});`, realm);
  const evaluate = <T = unknown>(source: string): T => runInContext(source, realm) as T;
  const clone = (value: unknown) => evaluate(`JSON.parse(${JSON.stringify(JSON.stringify(value))})`);
  const emit = (name: string, event: unknown = {}) => { for (const handler of [...events.get(name) ?? []]) handler(event); };
  return {
    messages, readyMessages, timers, parent, port, evaluate, get closed() { return closed; },
    ready: evaluate<Promise<void>>("client.ready"),
    connect: (changes: { source?: unknown; origin?: string; nonce?: string; context?: unknown; ports?: unknown[] } = {}) => emit("message", {
      source: changes.source ?? parent, origin: changes.origin ?? appOrigin,
      data: clone({ type: "camel-ui-connect", nonce: changes.nonce ?? nonce, context: changes.context ?? context }), ports: changes.ports ?? [port],
    }),
    call: (args = '{ by: 1 }', method = '"increment"') => evaluate<Promise<unknown>>(`client.bot.call(${method}, ${args})`),
    response: (data: unknown) => port.onmessage?.({ data: clone(data) }),
    pagehide: () => emit("pagehide"),
    expire: () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } },
  };
}
const tick = async () => { await Promise.resolve(); await Promise.resolve(); };
const code = (expected: string) => (error: unknown) => (error as { code?: string }).code === expected;

test("the client connects only to the exact parent, origin, nonce and one transferred port", async () => {
  const page = client();
  assert.deepEqual(page.readyMessages, [{ data: { type: "camel-ui-ready", nonce }, origin: appOrigin }]);
  for (const invalid of [{ source: {} }, { origin: "https://attacker.invalid" }, { nonce: "wrong" }, { ports: [] }, { ports: [page.port, page.port] }]) page.connect(invalid);
  assert.equal(page.port.onmessage, null);
  page.connect();
  await page.ready;
  assert.deepEqual(plain(page.evaluate("client.bot.context")), context);
  assert.equal(page.evaluate("Object.isFrozen(client.bot.context) && Object.isFrozen(client.bot.context.guild) && Object.isFrozen(client.bot.context.methods)"), true);
  assert.equal(page.timers.size, 0);
  page.connect({ context: { ...context, guild: null } });
  assert.equal(page.evaluate("client.bot.context.guild.id"), "guild", "a connected page cannot be rebound to a new context");
  page.pagehide();
});

test("calls wait for context, transmit only declared method arguments and settle once", async () => {
  const page = client();
  const call = page.call();
  await tick();
  assert.deepEqual(page.messages, []);
  page.connect();
  await tick();
  assert.deepEqual(page.messages, [{ id: "1", type: "call", method: "increment", args: { by: 1 } }]);
  page.response({ id: "unknown", result: 99 });
  page.response({ id: "1", result: 2 });
  assert.equal(await call, 2);
  page.response({ id: "1", result: 99 });
  assert.equal(page.timers.size, 0);
  const failed = page.call();
  await tick();
  page.response({ id: "2", error: { code: "stale_preview", message: "Preview changed" } });
  await assert.rejects(failed, error => code("stale_preview")(error) && (error as Error).message === "Preview changed");
  assert.equal(page.messages.length, 2, "the client never retries a possibly completed write");
  page.pagehide();
});

test("unknown methods and non-JSON arguments never reach the parent", async () => {
  const page = client(); page.connect(); await page.ready;
  await assert.rejects(page.call("null", '"unknown"'), code("unknown_method"));
  for (const args of ["undefined", "NaN", "Infinity", "1n", "() => 1", "Symbol('x')", "new Date()", "{ by: undefined }", "{ toJSON() { throw Error('must not run'); } }", "[ , ]", "Object.assign(new Array(1), { other: 1 })", "(() => { const x = {}; x.self = x; return x; })()", "({ [Symbol('key')]: 1 })", "Array.from({ length: 34 }).reduce(value => ({ value }), null)"]) {
    await assert.rejects(page.call(args), code("invalid_request"), args);
  }
  await assert.rejects(page.call('"x".repeat(32769)'), code("payload_too_large"));
  assert.deepEqual(page.messages, []);
  page.pagehide();
});

test("disconnect, pagehide and deadlines reject pending calls without retrying", async () => {
  const page = client(); page.connect(); await page.ready;
  const call = page.call(); await tick();
  page.response({ type: "disconnect", error: { code: "stale_preview", message: "Saved code changed" } });
  await assert.rejects(call, code("stale_preview"));
  assert.equal(page.closed, true);
  assert.equal(page.timers.size, 0);
  await assert.rejects(page.call(), code("disconnected"));
  assert.equal(page.messages.length, 1);

  const timed = client(); timed.connect(); await timed.ready;
  const unknownOutcome = timed.call(); await tick(); timed.expire();
  await assert.rejects(unknownOutcome, code("outcome_unknown"));
  assert.equal(timed.messages.length, 1);
  const closed = timed.call(); await tick(); timed.pagehide();
  await assert.rejects(closed, code("disconnected"));
  assert.equal(timed.timers.size, 0);

  const missing = client(); missing.expire();
  await assert.rejects(missing.ready, code("connection_timeout"));
  const invalid = client("#nonce=short");
  await assert.rejects(invalid.ready, code("invalid_context"));
  assert.deepEqual(invalid.readyMessages, []);
});

test("invalid results and message deserialization errors fail closed", async () => {
  const page = client(); page.connect(); await page.ready;
  const result = page.call(); await tick();
  page.response({ id: "1" });
  await assert.rejects(result, code("invalid_response"));
  const pending = page.call(); await tick(); page.port.onmessageerror?.();
  await assert.rejects(pending, code("invalid_response"));
  assert.equal(page.closed, true);
});

test("generated method types preserve required fields, enums, arrays and nested output", () => {
  const types = generateBotUiTypes({ list: { scope: "bot", effect: "read", input: { type: "object", properties: { state: { type: "string", enum: ["open", "done"] } }, required: ["state"] }, output: { type: "array", items: { type: "object", properties: { id: { type: "integer" }, label: { type: "string" } }, required: ["id"] } } } });
  assert.match(types, /"state": "open" \| "done"/);
  assert.match(types, /Array<\{ "id": number; "label"\?: string; \}>/);
  assert.match(types, /call<M extends keyof Methods>/);
  assert.match(types, /readonly isOwner: true/);
});
