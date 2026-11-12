import assert from "node:assert/strict";
import { test } from "node:test";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { PICTURE_WORDS } from "../src/runtime/picture.ts";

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
