import { PictureError, pictureContentType, PICTURE_UPLOAD } from "../runtime/picture.ts";

/** Run inside PagePictures.upload, after its durable attempt charge. */
export async function readPictureUpload(request: Request): Promise<Uint8Array> {
  if (!pictureContentType(request.headers.get("content-type"))) throw new PictureError("type");
  return new Uint8Array(await request.arrayBuffer());
}

/** An overflow still goes through sign-in, rights, attempt counting and refusal logging, without retaining its body. */
export async function refuseLargePicture(handler: (request: Request) => Promise<Response>, url: string, headers: Headers,
  method: string): Promise<Response | undefined> {
  if (method !== "POST" || !PICTURE_UPLOAD.test(url)) return undefined;
  const body = new ReadableStream<Uint8Array>({ start(controller) { controller.error(new PictureError("input")); } });
  return handler(new Request(new URL(url, "http://localhost"), { method, headers, body, duplex: "half" } as RequestInit));
}
