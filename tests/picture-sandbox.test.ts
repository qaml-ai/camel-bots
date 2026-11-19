import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createServer, type Socket } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { PictureWorker } from "../src/runtime/pictures.ts";
import { frames } from "../src/runtime/sandbox-wire.ts";
import { PICTURE_FRAME_BYTES, PICTURE_LIMITS } from "../src/runtime/picture.ts";
import { pictureResponse } from "./fixtures/picture-response.ts";

const input = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

async function sandbox(t: TestContext, connect: (socket: Socket) => void) {
  const dir = await mkdtemp(join(tmpdir(), "picture-sandbox-"));
  const old = process.env.AGENT_SANDBOX_DIR;
  process.env.AGENT_SANDBOX_DIR = dir;
  const peers = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, peer => {
    peers.add(peer); peer.once("close", () => peers.delete(peer)); peer.on("error", () => {}); connect(peer);
  });
  t.after(async () => {
    if (old === undefined) delete process.env.AGENT_SANDBOX_DIR; else process.env.AGENT_SANDBOX_DIR = old;
    for (const peer of peers) peer.destroy();
    await new Promise<void>(resolve => server.close(() => resolve()));
    await rm(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject); server.listen(join(dir, "parse.sock"), resolve);
  });
}

test("parse uses its sandbox socket, carries a 10 MB input, and waits for exit before the next job", async t => {
  let running = false, calls = 0, exits = 0;
  await sandbox(t, peer => {
    assert.equal(running, false, "the previous decoder must have exited");
    running = true;
    const send = frames(peer, message => {
      calls++;
      const bytes = Buffer.from((message as { bytes: string }).bytes, "base64");
      assert.equal(bytes.length, PICTURE_LIMITS.inputBytes);
      send(pictureResponse);
    }, PICTURE_FRAME_BYTES);
    peer.once("end", () => setTimeout(() => { running = false; exits++; peer.end(); }, 40));
  });
  // An invalid local entry proves configured sockets never fall back to spawning it.
  const worker = new PictureWorker({ workerUrl: new URL("./missing-worker.ts", import.meta.url) });
  t.after(() => worker.close());
  const bytes = Buffer.alloc(PICTURE_LIMITS.inputBytes); input.copy(bytes);
  await Promise.all([worker.redraw(bytes), worker.redraw(bytes)]);
  assert.equal(calls, 2); assert.equal(exits, 2);
});

test("a parse timeout half-closes the socket and waits for the launcher before restarting", async t => {
  let running = false, calls = 0;
  await sandbox(t, peer => {
    assert.equal(running, false);
    running = true;
    const send = frames(peer, () => { if (++calls > 1) send(pictureResponse); }, PICTURE_FRAME_BYTES);
    peer.once("end", () => setTimeout(() => { running = false; peer.end(); }, 40));
  });
  const worker = new PictureWorker({ wallMs: 100 }); t.after(() => worker.close());
  const first = assert.rejects(worker.redraw(input), { code: "worker" });
  const next = worker.redraw(input);
  await first; assert.equal((await next).format, "jpg"); assert.equal(calls, 2);
});

test("a malformed sandbox frame refuses queued work when exit cannot be confirmed", async t => {
  let calls = 0;
  await sandbox(t, peer => {
    frames(peer, () => { calls++; peer.write(Buffer.from([0, 0, 0, 1, 123])); }, PICTURE_FRAME_BYTES);
  });
  const worker = new PictureWorker(); t.after(() => worker.close());
  await Promise.all([assert.rejects(worker.redraw(input), { code: "worker" }), assert.rejects(worker.redraw(input), { code: "worker" })]);
  await assert.rejects(worker.redraw(input), { code: "worker" });
  assert.equal(calls, 1);
});
