/**
 * An utterance's Opus packets (as Discord sends them: 48 kHz stereo, 20 ms each) as a file camelRun's transcription
 * takes: Ogg Opus (the packets as they are, in Ogg pages: no decoder, no native module, ~6 KB a second) or WAV
 * (decoded with opusscript, libopus compiled to WebAssembly: no native module either, but 16x the bytes).
 */

import OpusScript from "opusscript";

/** Samples (at 48 kHz) in an Opus packet, from its TOC byte (RFC 6716, 3.1). */
export function packetSamples(packet: Uint8Array): number {
  if (packet.length === 0) return 0;
  const toc = packet[0];
  const config = toc >> 3;
  // SILK 10/20/40/60 ms, hybrid 10/20 ms, CELT 2.5/5/10/20 ms.
  const frameMs = config < 12 ? [10, 20, 40, 60][config & 3] : config < 16 ? [10, 20][config & 1] : [2.5, 5, 10, 20][config & 3];
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return frames * frameMs * 48;
}

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    table[i] = r >>> 0;
  }
  return table;
})();

function oggCrc(page: Uint8Array): number {
  let crc = 0;
  for (const byte of page) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ byte) & 0xff]) >>> 0;
  return crc;
}

function oggPage(packets: Uint8Array[], granule: bigint, serial: number, sequence: number, flags: number): Buffer {
  const lacing: number[] = [];
  for (const packet of packets) {
    let left = packet.length;
    while (left >= 255) { lacing.push(255); left -= 255; }
    lacing.push(left);
  }
  const header = Buffer.alloc(27 + lacing.length);
  header.write("OggS", 0, "ascii");
  header[4] = 0;
  header[5] = flags;
  header.writeBigInt64LE(granule, 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(sequence, 18);
  header[26] = lacing.length;
  Buffer.from(lacing).copy(header, 27);
  const page = Buffer.concat([header, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/** Ogg Opus (RFC 7845) of these packets: OpusHead and OpusTags pages, then up to 50 packets (a second) a page. */
export function oggOpus(packets: Uint8Array[], channels = 2): Buffer {
  const serial = (Math.random() * 0xffffffff) >>> 0;
  const head = Buffer.alloc(19);
  head.write("OpusHead", 0, "ascii");
  head[8] = 1;
  head[9] = channels;
  head.writeUInt16LE(0, 10); // pre-skip: Discord's encoder delay is unknown; a few ms of warm-up don't hurt speech.
  head.writeUInt32LE(48_000, 12);
  head.writeInt16LE(0, 16);
  head[18] = 0;
  const vendor = Buffer.from("camel-voice-spike");
  const tags = Buffer.alloc(8 + 4 + vendor.length + 4);
  tags.write("OpusTags", 0, "ascii");
  tags.writeUInt32LE(vendor.length, 8);
  vendor.copy(tags, 12);
  const pages = [oggPage([head], 0n, serial, 0, 0x02), oggPage([tags], 0n, serial, 1, 0)];
  let granule = 0n;
  for (let i = 0; i < packets.length; i += 50) {
    const chunk = packets.slice(i, i + 50);
    for (const packet of chunk) granule += BigInt(packetSamples(packet));
    pages.push(oggPage(chunk, granule, serial, pages.length, i + 50 >= packets.length ? 0x04 : 0));
  }
  return Buffer.concat(pages);
}

/** 16-bit PCM WAV, mono 48 kHz (both channels averaged), of these packets decoded. */
export function wav(packets: Uint8Array[]): Buffer {
  const decoder = new OpusScript(48_000, 2, OpusScript.Application.VOIP);
  const chunks: Buffer[] = [];
  try {
    for (const packet of packets) {
      const stereo = decoder.decode(Buffer.from(packet));
      const mono = Buffer.alloc(stereo.length / 2);
      for (let i = 0; i < mono.length / 2; i++) mono.writeInt16LE((stereo.readInt16LE(i * 4) + stereo.readInt16LE(i * 4 + 2)) >> 1, i * 2);
      chunks.push(mono);
    }
  } finally {
    decoder.delete();
  }
  const pcm = Buffer.concat(chunks);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(48_000 * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

/** The Opus packets of an Ogg Opus file (for the offline check: the fixture as Discord would send it). */
export function oggPackets(file: Buffer): Buffer[] {
  const packets: Buffer[] = [];
  let pending: Buffer[] = [];
  let offset = 0;
  while (offset < file.length) {
    if (file.toString("ascii", offset, offset + 4) !== "OggS") throw new Error(`no Ogg page at ${offset}`);
    const segments = file[offset + 26];
    const lacing = file.subarray(offset + 27, offset + 27 + segments);
    let data = offset + 27 + segments;
    for (const size of lacing) {
      pending.push(file.subarray(data, data + size));
      data += size;
      if (size < 255) { packets.push(Buffer.concat(pending)); pending = []; }
    }
    offset = data;
  }
  return packets.filter((packet) => !packet.subarray(0, 8).equals(Buffer.from("OpusHead")) && !packet.subarray(0, 8).equals(Buffer.from("OpusTags")));
}
