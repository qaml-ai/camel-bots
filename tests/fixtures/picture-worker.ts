import type { Socket } from "node:net";
import { frames } from "../../src/runtime/sandbox-wire.ts";
import { PICTURE_FRAME_BYTES } from "../../src/runtime/picture.ts";
import { pictureResponse } from "./picture-response.ts";

// A tiny decoder stand-in for process scheduling/failure tests; image tests use the real parse job.
const send = frames(process.stdin as Socket, message => {
  const bytes = Buffer.from((message as { bytes: string }).bytes, "base64");
  const command = bytes[bytes.length - 1];
  if (command === 1) return; // Hangs until the parent's wall-clock deadline.
  if (command === 2) process.exit(1);
  if (command === 5) {
    const header = Buffer.alloc(4); header.writeUInt32BE(PICTURE_FRAME_BYTES + 1);
    process.stdout.write(header); return;
  }
  if (command === 6) { process.stdout.write(Buffer.from([0, 0, 0, 1, 123])); return; }
  setTimeout(() => {
    send(command === 4 ? { result: { ...pictureResponse.result, format: "png" } } : pictureResponse);
    process.stdout.write("", () => process.exit(0));
  }, command === 3 ? 40 : 0);
}, PICTURE_FRAME_BYTES, process.stdout as Socket);
