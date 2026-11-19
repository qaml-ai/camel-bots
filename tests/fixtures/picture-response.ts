// Only the JPEG header is needed by protocol tests; real image tests use sharp in the parse process.
export const pictureResponse = { result: { bytes: Buffer.from([
  0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0, 0xff, 0xd9,
]).toString("base64"), width: 1, height: 1, format: "jpg" } };
