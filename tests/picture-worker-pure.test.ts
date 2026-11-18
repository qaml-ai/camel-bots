import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { PICTURE_WORDS } from "../src/runtime/picture.ts";
import type { Ended } from "../src/runtime/sandbox.ts";
import { pictureResponse } from "./fixtures/picture-response.ts";
import { takeLimitHits } from "../src/ops/limit-hits.ts";

const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const refused = { code: "worker", message: PICTURE_WORDS.worker };

function fixture(t: TestContext, now?: () => number) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new PictureWorker({ wallMs: 10, now });
  t.after(() => worker.close());
  const log = t.mock.method(console, "error", () => {});
  const children: FakeChild[] = [];
  t.mock.method(worker as any, "spawn", () => {
    const child = new FakeChild(); children.push(child); return child;
  });
  return { worker, children, log };
}

class FakeChild {
  closed = false;
  killed = false;
  reply = (_message: unknown) => {};
  private ended = (_status: Ended) => {};
  listen(reply: (message: unknown) => void, ended: (status: Ended) => void) {
    this.reply = reply; this.ended = ended;
  }
  send() {}
  kill() { this.killed = true; }
  exit() { this.closed = true; this.ended({ code: 0, signal: null }); }
  socketError() { this.closed = true; this.ended({ code: null, signal: null, error: "EPIPE" }); }
}

function confined(t: TestContext) {
  const old = process.env.AGENT_SANDBOX_DIR;
  process.env.AGENT_SANDBOX_DIR = "/fake-picture-sandbox";
  t.after(() => { if (old === undefined) delete process.env.AGENT_SANDBOX_DIR; else process.env.AGENT_SANDBOX_DIR = old; });
}

test("scheduling waits for exit after a reply or timeout before starting queued work", async t => {
  const { worker, children, log } = fixture(t);
  const first = worker.redraw(bytes), second = worker.redraw(bytes);
  children[0].reply(pictureResponse);
  await Promise.resolve();
  assert.equal(children[0].killed, true);
  assert.equal(children.length, 1);
  children[0].exit();
  await first;
  assert.equal(children.length, 2);
  const failed = assert.rejects(second, refused);
  const third = worker.redraw(bytes);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(children[1].killed, true);
  assert.equal(children.length, 2);
  children[1].exit();
  await failed;
  assert.equal(children.length, 3);
  children[2].reply(pictureResponse); children[2].exit();
  await third;
  assert.equal(log.mock.callCount(), 0);
});

for (const reply of [false, true]) test(`a late exit after ${reply ? "a reply" : "a timeout"} reopens the worker for the next job`, async t => {
  const { worker, children, log } = fixture(t);
  const active = assert.rejects(worker.redraw(bytes), refused);
  const waiting = assert.rejects(worker.redraw(bytes), refused);
  if (reply) children[0].reply(pictureResponse);
  else t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(children[0].killed, true);
  t.mock.timers.tick(1000);
  await active; await waiting;
  await assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 1, "no new decoder while its predecessor's exit is unconfirmed");
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(log.mock.calls[0].arguments[0]), { type: "picture_worker_exit_delayed", retryMs: 30_000 });
  children[0].exit();
  await Promise.resolve();
  const next = worker.redraw(bytes);
  assert.equal(children.length, 2);
  children[1].reply(pictureResponse); children[1].exit();
  assert.equal((await next).format, "jpg");
});

test("a missing exit reopens after 30 seconds; its eventual exit cannot clear a later dirty child", async t => {
  const { worker, children } = fixture(t);
  const first = assert.rejects(worker.redraw(bytes), refused);
  t.mock.timers.tick(10); await Promise.resolve();
  t.mock.timers.tick(1000); await first;
  t.mock.timers.tick(29_999);
  await assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 1);
  t.mock.timers.tick(1);
  const second = assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 2);
  t.mock.timers.tick(10); await Promise.resolve();
  t.mock.timers.tick(1000); await second;
  children[0].exit(); await Promise.resolve();
  await assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 2);
  children[1].exit(); await Promise.resolve();
  const next = worker.redraw(bytes);
  children[2].reply(pictureResponse); children[2].exit();
  assert.equal((await next).width, 1);
});

test("explicit close stays closed even after a dirty child's exit or its cap", async t => {
  const { worker, children } = fixture(t);
  const first = assert.rejects(worker.redraw(bytes), refused);
  t.mock.timers.tick(10); await Promise.resolve();
  t.mock.timers.tick(1000); await first;
  await worker.close();
  children[0].exit(); await Promise.resolve();
  t.mock.timers.tick(30_000);
  await assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 1);
});

for (const when of ["active", "killing", "delayed"] as const) test(`a confined socket error while ${when} logs and reopens only after 30 seconds`, async t => {
  confined(t);
  const { worker, children, log } = fixture(t);
  const active = assert.rejects(worker.redraw(bytes), refused);
  const waiting = assert.rejects(worker.redraw(bytes), refused);
  if (when !== "active") {
    t.mock.timers.tick(10); await Promise.resolve();
    assert.equal(children[0].killed, true);
    if (when === "delayed") {
      t.mock.timers.tick(1000); await active; await waiting;
      t.mock.timers.tick(1000);
    }
  }
  children[0].socketError();
  await active; await waiting;
  assert.deepEqual(JSON.parse(log.mock.calls.at(-1)!.arguments[0]), { type: "picture_worker_socket_error", retryMs: 30_000 });
  t.mock.timers.tick(29_999);
  await assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 1, "neither the socket close nor an older exit promise reopens the decoder");
  t.mock.timers.tick(1);
  const next = worker.redraw(bytes);
  assert.equal(children.length, 2);
  children[1].reply(pictureResponse); children[1].exit();
  assert.equal((await next).format, "jpg");
});

test("explicit close stays closed after a socket-error pause expires", async t => {
  confined(t);
  const { worker, children } = fixture(t);
  const active = assert.rejects(worker.redraw(bytes), refused);
  children[0].socketError(); await active;
  await worker.close();
  t.mock.timers.tick(30_000);
  await assert.rejects(worker.redraw(bytes), refused);
  assert.equal(children.length, 1);
});

test("the node admits 60 redraws per minute, including failures, and refused work never spawns", async t => {
  let now = 1000;
  const { worker, children } = fixture(t, () => now);
  t.mock.method(console, "log", () => {}); takeLimitHits();
  const busy = { code: "busy", message: "Lots of uploads right now. Try again in a moment." };
  const queued = Array.from({ length: 5 }, () => worker.redraw(bytes));
  await assert.rejects(worker.redraw(bytes), busy);
  for (let i = 0; i < 60; i++) {
    const job = i < 5 ? queued[i] : worker.redraw(bytes);
    const result = i === 59 ? assert.rejects(job, { code: "corrupt" }) : job;
    children[i].reply(i === 59 ? { error: "corrupt" } : pictureResponse); children[i].exit();
    await result;
  }
  await assert.rejects(worker.redraw(bytes), busy);
  now += 59_999;
  await assert.rejects(worker.redraw(bytes), busy);
  assert.equal(children.length, 60, "rate and queue refusals never start another decoder");
  assert.deepEqual(takeLimitHits().filter(hit => hit.limit === "pictures_node_rate"), [
    { limit: "pictures_node_rate", bot: null, owner: null, value: 60, n: 2 },
  ]);
  now++;
  const next = worker.redraw(bytes);
  assert.equal(children.length, 61);
  children[60].reply(pictureResponse); children[60].exit();
  assert.equal((await next).width, 1);
});
