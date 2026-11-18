// A tiny decoder stand-in for process scheduling/failure tests; image tests use the real sharp worker.
process.on("message", (bytes: Uint8Array) => {
  const command = bytes[bytes.length - 1];
  if (command === 1) return; // Hangs until the parent's wall-clock deadline.
  if (command === 2) { process.exit(1); }
  setTimeout(() => process.send!({ result: { bytes, width: 1, height: 1, format: "png" } }), command === 3 ? 40 : 0);
});
process.on("disconnect", () => process.exit(0));
