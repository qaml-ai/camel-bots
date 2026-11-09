// A preview's read forwarded to its owner is tried once more when the forward fails (Dispatcher.previewQueryAnswer):
// in a deploy, a node on the way answers 500 as ownership moves, or the owner is gone. The statement's own error is
// an answer, not a failure, and a node that was forwarded to doesn't try again itself.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Dispatcher } from "../src/app/dispatcher.ts";

/** An owner node's internal endpoint: answers each call with the next of `answers` (the last one from then on). */
async function owner(answers: Array<{ status: number; body: unknown }>) {
  const calls: Array<{ path: string; body: any }> = [];
  const server = createServer((request, response) => {
    let text = "";
    request.on("data", chunk => { text += chunk; });
    request.on("end", () => {
      calls.push({ path: request.url ?? "", body: JSON.parse(text) });
      const answer = answers[Math.min(calls.length, answers.length) - 1];
      response.writeHead(answer.status, { "content-type": "application/json" }).end(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  after(() => new Promise(resolve => server.close(resolve)));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, calls };
}

/** A dispatcher that owns nothing: every store is on "node-b", at `url`. */
const asker = (url: string, options: object = {}) => new Dispatcher({
  node: "node-a", internalSecret: "test-secret", forwardWaitMs: 200, previewQueryRetryMs: 10,
  store: { route: async () => ({ node: "node-b" }) },
  db: { query: async () => ({ rows: [{ url }] }) },
  ...options,
} as any);

const request = { store: "bot--preview-1", sql: "select 1 as one" };
const rows = { columns: ["one"], rows: [[1]] };

test("a preview read's failed forward is tried once more: a 500 on the way, then the answer", async () => {
  const node = await owner([{ status: 500, body: { error: "ownership kept moving while this was forwarded" } }, { status: 200, body: rows }]);
  assert.deepEqual(await asker(node.url).previewQuery(request), rows);
  assert.equal(node.calls.length, 2);
  assert.deepEqual(node.calls.map(call => [call.path, call.body.hops, call.body.sql]), [["/internal/preview-query", 1, "select 1 as one"], ["/internal/preview-query", 1, "select 1 as one"]]);
});

test("a draining owner (503) is waited for, then tried once more", async () => {
  // Draining for longer than the forward's wait (200 ms here), then gone to an owner that answers.
  const node = await owner([...Array.from({ length: 3 }, () => ({ status: 503, body: "draining" })), { status: 200, body: rows }]);
  const dispatcher = asker(node.url, { forwardWaitMs: 150 });
  assert.deepEqual(await dispatcher.previewQuery(request), rows);
  assert.ok(node.calls.length >= 3, `${node.calls.length} calls`);
});

test("an owner that can't be reached: once more, then the failure", async () => {
  // Nothing listens there: the connection is refused.
  const dispatcher = asker("http://127.0.0.1:9", { forwardWaitMs: 50 });
  await assert.rejects(dispatcher.previewQuery(request), /^Error: forwarding to node-b failed: /);
});

test("still failing after its one more try: the failure, after two calls and no more", async () => {
  const node = await owner([{ status: 500, body: { error: "boom" } }]);
  await assert.rejects(asker(node.url).previewQuery(request), /forwarding to node-b failed: 500 .*boom/);
  assert.equal(node.calls.length, 2);
});

test("the statement's own error is an answer: not tried again", async () => {
  const node = await owner([{ status: 200, body: { error: "no such table: tickets" } }]);
  await assert.rejects(asker(node.url).previewQuery(request), /^Error: no such table: tickets$/);
  assert.equal(node.calls.length, 1);
});

test("a node that was forwarded to doesn't try again: the asker does", async () => {
  const node = await owner([{ status: 500, body: { error: "boom" } }]);
  await assert.rejects(asker(node.url).previewQueryAnswer(request, 1), /forwarding to node-b failed: 500/);
  assert.equal(node.calls.length, 1);
});
