import { test } from "node:test";
import assert from "node:assert/strict";
import { Opus } from "../src/app/voice-v2/media/opus.ts";
import { oggOpus, packetSamples } from "../src/app/voice-v2/media/audio.ts";
import { assemble, Recorder } from "../src/app/voice-v2/media/recorder.ts";
import { speechPacket } from "./voice-v2/voice-fakes.ts";

/**
 * Voice recordings (src/voice/recorder.ts, src/voice-sessions.ts): a session's audio kept as Ogg Opus only while the
 * tenant records it, in chunks in storage, made into files when it ends, and gone when they expire.
 */

/** An Ogg stream's pages: each page's granule position, its packets (by lacing), and the OpusHead's channel count. */
function readOgg(bytes: Uint8Array) {
  const buffer = Buffer.from(bytes);
  const pages: { granule: bigint; packets: Buffer[]; segments: number }[] = [];
  for (let at = 0; at < buffer.length;) {
    assert.equal(buffer.toString("ascii", at, at + 4), "OggS", "a page starts with OggS");
    const segments = buffer[at + 26];
    const lacing = [...buffer.subarray(at + 27, at + 27 + segments)];
    let offset = at + 27 + segments;
    const packets: Buffer[] = [];
    let current: Buffer[] = [];
    for (const size of lacing) {
      current.push(buffer.subarray(offset, offset + size));
      offset += size;
      if (size < 255) { packets.push(Buffer.concat(current)); current = []; }
    }
    pages.push({ granule: buffer.readBigInt64LE(at + 6), packets, segments });
    at = offset;
  }
  const head = pages[0].packets[0];
  assert.equal(head.toString("ascii", 0, 8), "OpusHead");
  return { pages, channels: head[9], audio: pages.slice(2).flatMap(page => page.packets), seconds: Number(pages.at(-1)!.granule) / 48_000 };
}

test("Ogg pages never hold more than 255 lacing segments, however large the packets", () => {
  const big = Array.from({ length: 60 }, () => Uint8Array.from([0x78, ...Array.from({ length: 1_000 }, () => 7)]));
  const { pages, audio, seconds } = readOgg(oggOpus(big));
  assert.ok(pages.every(page => page.segments <= 255));
  assert.equal(audio.length, 60);
  assert.equal(seconds, 1.2);
});

test("tracks line up from the recording's start: each speaker's packets in their slots, silence between", () => {
  const start = 1_000_000;
  const recorder = new Recorder({ startedAt: start, tracks: "speakers", maxBytes: 1024 * 1024, maxMinutes: 60, now: start });
  // Ana speaks at once; Bo a second in, two packets that arrived together (a jitter burst) go to consecutive slots.
  recorder.add([{ speaker: "ana", at: start, packet: speechPacket(0) }, { speaker: "ana", at: start + 20, packet: speechPacket(1) }]);
  recorder.add([{ speaker: "bo", at: start + 1_000, packet: speechPacket(2) }, { speaker: "bo", at: start + 1_000, packet: speechPacket(3) }]);
  const { files, seconds } = assemble([recorder.chunk(true, start + 2_000)!], "speakers");
  recorder.close();
  assert.equal(seconds, 1.04);
  assert.deepEqual(files.map(file => [file.name, file.speakerId, file.seconds]), [["ana.ogg", "ana", 1.04], ["bo.ogg", "bo", 1.04]]);
  const ana = readOgg(files[0].data), bo = readOgg(files[1].data);
  assert.equal(ana.channels, 2, "a speaker's track is as Discord sent it: stereo");
  assert.equal(ana.audio.length, 52);
  assert.deepEqual([...ana.audio[0]], [...speechPacket(0)]);
  assert.deepEqual([...ana.audio[2]], [0xf8, 0xff, 0xfe], "silence where Ana said nothing");
  assert.deepEqual([...bo.audio[50]], [...speechPacket(2)]);
  assert.deepEqual([...bo.audio[51]], [...speechPacket(3)]);
  assert.equal(ana.seconds, bo.seconds);
});

test("a mix is everyone decoded, summed and encoded again: one mono file as long as the call", () => {
  const start = 2_000_000;
  const recorder = new Recorder({ startedAt: start, tracks: "mixed", maxBytes: 1024 * 1024, maxMinutes: 60, now: start });
  const packets = [];
  for (let index = 0; index < 50; index++) {
    packets.push({ speaker: "ana", at: start + index * 20, packet: speechPacket(index) });
    packets.push({ speaker: "300000000000000003", at: start + index * 20, packet: speechPacket(index + 3) });
  }
  recorder.add(packets);
  const first = recorder.chunk(false, start + 1_000)!;
  const last = recorder.chunk(true, start + 1_100)!;
  recorder.close();
  const { files, seconds } = assemble([first, last], "mixed");
  assert.equal(files.length, 1);
  assert.equal(files[0].name, "recording.ogg");
  assert.equal(seconds, 1);
  const ogg = readOgg(files[0].data);
  assert.equal(ogg.channels, 1);
  assert.equal(ogg.seconds, 1);
  // It decodes, and is loud where they spoke.
  const decoder = new Opus(48_000, 1, "voip");
  const pcm = Buffer.concat(ogg.audio.map(packet => decoder.decode(packet)));
  decoder.delete();
  let peak = 0;
  for (let i = 0; i < pcm.length; i += 2) peak = Math.max(peak, Math.abs(pcm.readInt16LE(i)));
  assert.ok(peak > 3_000, `the mix is loud (peak ${peak})`);
  assert.equal(ogg.audio.reduce((sum, packet) => sum + packetSamples(packet), 0), 48_000);
  // At 16 kbps: a second is about 2 KB.
  assert.ok(ogg.audio.reduce((sum, packet) => sum + packet.length, 0) < 2_600, "encoded at the mix's bitrate");
});

test("a recorder says when it is past its limits, and keeps no more than maxBytes", () => {
  const start = 3_000_000;
  const recorder = new Recorder({ startedAt: start, tracks: "speakers", maxBytes: 1024 * 1024, maxMinutes: 1, now: start });
  assert.equal(recorder.full(start + 59_000), undefined);
  assert.equal(recorder.full(start + 60_000), "max_duration");
  const huge = Uint8Array.from([0x78, ...Array.from({ length: 1_200 }, () => 1)]);
  recorder.add(Array.from({ length: 1_000 }, (_, index) => ({ speaker: "ana", at: start + index * 20, packet: huge })));
  assert.equal(recorder.full(start), "max_size");
  assert.ok(recorder.bytes < 1024 * 1024 + 1_300);
  recorder.close();
});

/** A cluster whose nodes keep recordings in one object store, with an endpoint for voice.recording.ended. */
