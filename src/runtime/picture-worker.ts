import { redrawPicture } from "./picture-redraw.ts";
import { PictureError, type PictureResponse } from "./picture.ts";

process.on("message", async (bytes: Uint8Array) => {
  let response: PictureResponse;
  try { response = { result: await redrawPicture(bytes) }; }
  catch (error) { response = { error: error instanceof PictureError ? error.code : "worker" }; }
  process.send!(response);
  (globalThis as { gc?: () => void }).gc?.();
});
process.on("disconnect", () => process.exit(0));
