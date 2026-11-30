import { PICTURE_LIMITS, PictureError, pictureContentType, PICTURE_UPLOAD } from "../runtime/picture.ts";

/** Run inside PagePictures.upload, after its durable attempt charge. */
export async function readPictureUpload(request: Request, maxBytes = PICTURE_LIMITS.inputBytes): Promise<Uint8Array> {
  if (!pictureContentType(request.headers.get("content-type"))) throw new PictureError("type");
  const lengthHeader = request.headers.get("content-length");
  if (lengthHeader !== null) {
    const declared = Number(lengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await request.body?.cancel?.().catch(() => {});
      throw new PictureError("input");
    }
  }
  if (request.body) {
    const reader = request.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value?.byteLength) continue;
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new PictureError("input");
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) {
      const only = chunks[0]!;
      return new Uint8Array(only.buffer, only.byteOffset, only.byteLength);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      out.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return out;
  }
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.byteLength > maxBytes) throw new PictureError("input");
  return bytes;
}

/** An overflow still goes through sign-in, rights, attempt counting and refusal logging, without retaining its body. */
export async function refuseLargePicture(handler: (request: Request) => Promise<Response>, url: string, headers: Headers,
  method: string): Promise<Response | undefined> {
  if (method !== "POST" || !PICTURE_UPLOAD.test(url)) return undefined;
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new PictureError("input")); } });
  return handler(new Request(new URL(url, "http://localhost"), { method, headers, body, duplex: "half" } as RequestInit));
}
