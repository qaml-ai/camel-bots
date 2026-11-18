import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { PICTURE_WORDS } from "../src/runtime/picture.ts";
import type { Ended } from "../src/runtime/sandbox.ts";
import { pictureResponse } from "./fixtures/picture-response.ts";

const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const refused = { code: "worker", message: PICTURE_WORDS.worker };

function fixture(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new PictureWorker({ wallMs: 10 });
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
