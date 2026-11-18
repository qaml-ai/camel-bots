import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { PictureError, PICTURE_WORDS } from "../src/runtime/picture.ts";

test("closing an idle worker waits for its exit without another event-loop handle", async () => {
  const worker = new PictureWorker({ workerUrl: new URL("./fixtures/picture-worker.ts", import.meta.url) });
  await worker.redraw(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
  await worker.close();
});

test("an immediate child exit rejects active and queued jobs with its stderr and exit code", async t => {
  const worker = new PictureWorker({ workerUrl: new URL("./fixtures/picture-worker-exit.ts", import.meta.url) });
  t.after(() => worker.close());
  const exited = (error: unknown) => {
    assert.ok(error instanceof PictureError);
    assert.equal(error.code, "worker");
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /code 23/);
    assert.match(error.cause.message, /fixture exited before replying/);
    return true;
  };
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  await Promise.all([assert.rejects(worker.redraw(bytes), exited), assert.rejects(worker.redraw(bytes), exited)]);
});

test("a worker module's import failure is reported instead of leaving a redraw pending", async t => {
  const worker = new PictureWorker({ workerUrl: new URL("./fixtures/picture-worker-import-error.ts", import.meta.url) });
  t.after(() => worker.close());
  await assert.rejects(worker.redraw(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0])), (error: unknown) => {
    assert.ok(error instanceof PictureError);
    assert.equal(error.code, "worker");
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /code 1/);
    assert.match(error.cause.message, /ERR_MODULE_NOT_FOUND/);
    return true;
  });
});

test("the hard deadline settles jobs even if a killed child never emits exit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new PictureWorker({ wallMs: 10 });
  const child = Object.assign(new EventEmitter(), {
    exitCode: null, signalCode: null, ref() {}, unref() {},
    channel: { ref() {}, unref() {} }, send() {}, kill() { return true; },
  });
  const spawn = t.mock.method(worker as any, "spawn", () => child);
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]);
  const active = assert.rejects(worker.redraw(bytes), { code: "worker", message: PICTURE_WORDS.worker });
  const waiting = assert.rejects(worker.redraw(bytes), { code: "worker", message: PICTURE_WORDS.worker });
  t.mock.timers.tick(10);
  await Promise.resolve(); // The redraw deadline starts the bounded exit wait.
  t.mock.timers.tick(1000);
  await active; await waiting; await worker.close();
  await assert.rejects(worker.redraw(bytes), { code: "worker" });
  assert.equal(spawn.mock.callCount(), 1, "a child whose exit was not confirmed cannot overlap another decoder");
});

test("process queue is bounded; timeouts and crashes restart it; close rejects waiting work", async t => {
  const bytes = (command: number) => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, command]);
  const worker = new PictureWorker({ wallMs: 3000, workerUrl: new URL("./fixtures/picture-worker.ts", import.meta.url) });
  t.after(() => worker.close());
  const jobs = Array.from({ length: 5 }, () => worker.redraw(bytes(3)));
  await assert.rejects(worker.redraw(bytes(0)), { message: PICTURE_WORDS.busy });
  assert.equal((await Promise.all(jobs)).length, 5);
  await assert.rejects(worker.redraw(bytes(2)), { message: PICTURE_WORDS.worker });
  assert.equal((await worker.redraw(bytes(0))).width, 1);
  await assert.rejects(worker.redraw(bytes(1)), { message: PICTURE_WORDS.worker });
  assert.equal((await worker.redraw(bytes(0))).width, 1);
  const active = assert.rejects(worker.redraw(bytes(1)), { message: PICTURE_WORDS.worker });
  const waiting = assert.rejects(worker.redraw(bytes(0)), { message: PICTURE_WORDS.worker });
  await worker.close(); await active; await waiting;
});
