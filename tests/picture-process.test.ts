import assert from "node:assert/strict";
import { test } from "node:test";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { PictureError, PICTURE_WORDS } from "../src/runtime/picture.ts";

test("a completed parse job exits before the worker closes", async () => {
  const worker = new PictureWorker({ workerUrl: new URL("./fixtures/picture-worker.ts", import.meta.url) });
  await worker.redraw(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 0]));
  await worker.close();
});

test("an immediate child exit rejects active and queued jobs with its exit code", async t => {
  const worker = new PictureWorker({ workerUrl: new URL("./fixtures/picture-worker-exit.ts", import.meta.url) });
  t.after(() => worker.close());
  const exited = (error: unknown) => {
    assert.ok(error instanceof PictureError);
    assert.equal(error.code, "worker");
    assert.ok(error.cause instanceof Error);
    assert.match(error.cause.message, /code 23/);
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
    return true;
  });
});

test("the hard deadline settles jobs even if a killed child never emits exit", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new PictureWorker({ wallMs: 10 });
  const child = { closed: false, listen() {}, send() {}, kill() {} };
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

test("invalid responses, oversized frames and malformed JSON fail and the next process starts", async t => {
  const worker = new PictureWorker({ workerUrl: new URL("./fixtures/picture-worker.ts", import.meta.url) });
  t.after(() => worker.close());
  const bytes = (command: number) => Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, command]);
  for (const command of [4, 5, 6]) {
    await assert.rejects(worker.redraw(bytes(command)), { code: "worker" });
    assert.equal((await worker.redraw(bytes(0))).format, "jpg");
  }
});

test("pure scheduling waits for exit after a reply or timeout before starting queued work", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const worker = new PictureWorker({ wallMs: 10 });
  const children: { closed: boolean; killed: boolean; reply: (message: unknown) => void; exit: () => void }[] = [];
  t.mock.method(worker as any, "spawn", () => {
    let ended: () => void = () => {};
    const child = { closed: false, killed: false, reply: (_message: unknown) => {},
      exit() { child.closed = true; ended(); },
      listen(reply: (message: unknown) => void, onClose: (status: { code: number; signal: null }) => void) {
        child.reply = reply; ended = () => onClose({ code: 0, signal: null });
      }, send() {}, kill() { child.killed = true; },
    };
    children.push(child); return child;
  });
  const bytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const first = worker.redraw(bytes), second = worker.redraw(bytes);
  const { pictureResponse } = await import("./fixtures/picture-response.ts");
  children[0].reply(pictureResponse);
  await Promise.resolve();
  assert.equal(children[0].killed, true);
  assert.equal(children.length, 1);
  children[0].exit();
  await first;
  assert.equal(children.length, 2);
  const failed = assert.rejects(second, { code: "worker" });
  const third = worker.redraw(bytes);
  t.mock.timers.tick(10);
  await Promise.resolve();
  assert.equal(children[1].killed, true);
  assert.equal(children.length, 2);
  children[1].exit();
  await failed;
  assert.equal(children.length, 3);
  children[2].reply(pictureResponse); children[2].exit();
  await third; await worker.close();
});
