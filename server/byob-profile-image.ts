function dimensions(width: number, height: number) {
  return (
    width > 0 &&
    height > 0 &&
    width <= 4096 &&
    height <= 4096 &&
    width * height <= 16777216
  );
}
// Bounded structural sniffing; Discord performs final image decoding. No host
// decoder, URL fetching or decompression of attacker-controlled images.
export function validProfileImage(prefix: string, bytes: Buffer) {
  if (prefix === "data:image/png;base64")
    return (
      bytes.length >= 57 &&
      bytes
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      bytes.readUInt32BE(8) === 13 &&
      bytes.toString("ascii", 12, 16) === "IHDR" &&
      bytes
        .subarray(-12)
        .equals(Buffer.from("0000000049454e44ae426082", "hex")) &&
      dimensions(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
    );
  if (prefix === "data:image/gif;base64")
    return (
      bytes.length >= 14 &&
      ["GIF87a", "GIF89a"].includes(bytes.toString("ascii", 0, 6)) &&
      bytes.at(-1) === 59 &&
      dimensions(bytes.readUInt16LE(6), bytes.readUInt16LE(8))
    );
  if (
    prefix !== "data:image/jpeg;base64" ||
    bytes.length < 4 ||
    bytes[0] !== 255 ||
    bytes[1] !== 216 ||
    bytes.at(-2) !== 255 ||
    bytes.at(-1) !== 217
  )
    return false;
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset++] !== 255) return false;
    while (bytes[offset] === 255) offset++;
    const marker = bytes[offset++];
    if (marker === 218 || marker === 217 || marker === undefined) return false;
    if (marker === 1 || (marker >= 208 && marker <= 215)) continue;
    if (offset + 2 > bytes.length) return false;
    const size = bytes.readUInt16BE(offset);
    if (size < 2 || offset + size > bytes.length) return false;
    if (
      [
        192, 193, 194, 195, 197, 198, 199, 201, 202, 203, 205, 206, 207,
      ].includes(marker)
    )
      return (
        size >= 8 &&
        dimensions(
          bytes.readUInt16BE(offset + 5),
          bytes.readUInt16BE(offset + 3),
        )
      );
    offset += size;
  }
  return false;
}
