import assert from "node:assert/strict";
import { test } from "node:test";
import { readPictureUpload, refuseLargePicture } from "../src/api/picture-upload.ts";
import { PictureError } from "../src/runtime/picture.ts";

test("readPictureUpload rejects declared Content-Length > maxBytes without reading body", async () => {
  let pulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled++;
      controller.enqueue(new Uint8Array(4));
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request("https://example.test/api/servers/1/bots/b/pictures", {
    method: "POST",
    headers: { "content-type": "image/png", "content-length": "100" },
    body,
    duplex: "half",
  } as RequestInit);

  await assert.rejects(
    readPictureUpload(req, 16),
    (err: unknown) => err instanceof PictureError && err.code === "input",
  );
  assert.equal(pulled, 0, "must not pull body chunks when Content-Length exceeds cap");
  assert.equal(cancelled, true, "must cancel the unread stream");
});

test("readPictureUpload stops reading a chunked stream as soon as cumulative bytes exceed maxBytes", async () => {
  let chunksPulled = 0;
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      chunksPulled++;
      if (chunksPulled <= 10) {
        controller.enqueue(new Uint8Array(6).fill(chunksPulled));
      } else {
        controller.close();
      }
    },
    cancel() {
      cancelled = true;
    },
  });
  const req = new Request("https://example.test/api/servers/1/bots/b/pictures", {
    method: "POST",
    headers: { "content-type": "image/jpeg" },
    body,
    duplex: "half",
  } as RequestInit);

  await assert.rejects(
    readPictureUpload(req, 16),
    (err: unknown) => err instanceof PictureError && err.code === "input",
  );
  assert.ok(chunksPulled <= 4, `should stop pulling promptly once >16 bytes read (pulled ${chunksPulled})`);
  assert.equal(cancelled, true, "must cancel stream on overflow");
});

test("readPictureUpload buffers multi-chunk streams within maxBytes and supports Request mocks without body", async () => {
  const chunks = [new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), new Uint8Array([6, 7, 8])];
  let idx = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (idx < chunks.length) controller.enqueue(chunks[idx++]!);
      else controller.close();
    },
  });
  const req = new Request("https://example.test/api/servers/1/bots/b/pictures", {
    method: "POST",
    headers: { "content-type": "image/webp" },
    body,
    duplex: "half",
  } as RequestInit);
  const result = await readPictureUpload(req, 8);
  assert.deepEqual(result, new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]));

  // Mock Request without .body (only headers + arrayBuffer)
  const mockOk = {
    headers: new Headers({ "content-type": "image/gif" }),
    body: null,
    arrayBuffer: async () => new Uint8Array([10, 20, 30]).buffer,
  } as unknown as Request;
  assert.deepEqual(await readPictureUpload(mockOk, 8), new Uint8Array([10, 20, 30]));

  const mockTooBig = {
    headers: new Headers({ "content-type": "image/gif" }),
    body: null,
    arrayBuffer: async () => new Uint8Array(9).buffer,
  } as unknown as Request;
  await assert.rejects(
    readPictureUpload(mockTooBig, 8),
    (err: unknown) => err instanceof PictureError && err.code === "input",
  );

  // Non-image content-type still rejects with "type"
  const wrongType = new Request("https://example.test/api/servers/1/bots/b/pictures", {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: new Uint8Array([1, 2, 3]),
  });
  await assert.rejects(
    readPictureUpload(wrongType, 8),
    (err: unknown) => err instanceof PictureError && err.code === "type",
  );
});

test("refuseLargePicture propagates PictureError('input') through readPictureUpload", async () => {
  let caught: unknown;
  const res = await refuseLargePicture(
    async req => {
      try {
        await readPictureUpload(req, 1024);
      } catch (err) {
        caught = err;
        return new Response("too large", { status: 413 });
      }
      return new Response("ok");
    },
    "/api/servers/100/bots/bot1/pictures",
    new Headers({ "content-type": "image/jpeg" }),
    "POST",
  );
  assert.equal(res?.status, 413);
  assert.ok(caught instanceof PictureError && caught.code === "input");
});
