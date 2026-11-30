import type { Socket } from "node:net";
import os from "node:os";
import { frames } from "./runtime/sandbox-wire.ts";
import { PICTURE_FRAME_BYTES, PICTURE_LIMITS, PictureError, type PictureResponse } from "./runtime/picture.ts";
import { redrawAsset, redrawPicture } from "./runtime/picture-redraw.ts";

// One file per process, under the image launcher's parse sandbox (or Confined's local test fallback).
// Let the node's event loop run first when decoding competes for CPU.
try { os.setPriority(19); } catch { /* A platform without priority control can still decode. */ }
let started = false;
process.stdin.on("error", () => process.exit(1));
process.stdout.on("error", () => process.exit(1));
const send = frames(process.stdin as Socket, async message => {
  if (started) return;
  started = true;
  process.stdin.pause();
  let response: PictureResponse;
  try {
    const job = message as { bytes?: unknown; kind?: "asset" } | null;
    const input = job?.bytes;
    if (typeof input !== "string" || input.length > 4 * Math.ceil(PICTURE_LIMITS.inputBytes / 3)) throw new PictureError("input");
    const bytes = Buffer.from(input, "base64");
    if (bytes.toString("base64") !== input) throw new PictureError("corrupt");
    const result = job?.kind === "asset" ? await redrawAsset(bytes) : await redrawPicture(bytes);
    response = { result: { ...result, bytes: Buffer.from(result.bytes).toString("base64") } };
  } catch (error) { response = { error: error instanceof PictureError ? error.code : "worker" }; }
  send(response);
  // Flush, then exit. Do not end stdout: on the launcher's socket that would signal EOF before it reaps us.
  process.stdout.write("", () => process.exit(0));
}, PICTURE_FRAME_BYTES, process.stdout as Socket);
