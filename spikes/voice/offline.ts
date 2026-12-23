/**
 * What can be checked without Discord: the native DAVE module loads here, the fixture's packets (as Discord would send
 * them) become a valid Ogg Opus and WAV, and what each step costs in CPU per second of speech. With a camelRun key it
 * also transcribes the Ogg Opus and WAV, for the transcription's latency on its own.
 *
 *   node --experimental-strip-types offline.ts [--out dir]
 */

import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { generateDependencyReport } from "@discordjs/voice";
import davey from "@snazzah/davey";
import { Agents } from "@camelai/run";
import { oggOpus, oggPackets, packetSamples, wav } from "./audio.ts";
import { camelRunFromEnv } from "./listen.ts";
import { Segmenter, type Segment } from "./segment.ts";
import { FIXTURE, FIXTURE_PHRASES } from "./speak.ts";

console.log(generateDependencyReport());
console.log(JSON.stringify({ type: "davey", version: davey.VERSION, daveProtocolVersion: davey.DAVE_PROTOCOL_VERSION, platform: `${process.platform}-${process.arch}`, node: process.version }));

const packets = oggPackets(readFileSync(FIXTURE));
const seconds = packets.reduce((sum, packet) => sum + packetSamples(packet), 0) / 48_000;
const time = (fn: () => void, repeat: number) => {
  const start = process.cpuUsage();
  for (let i = 0; i < repeat; i++) fn();
  const used = process.cpuUsage(start);
  return (used.user + used.system) / 1000 / repeat;
};

let ogg: Buffer = Buffer.alloc(0);
let pcm: Buffer = Buffer.alloc(0);
const oggMs = time(() => { ogg = oggOpus(packets); }, 20);
const wavMs = time(() => { pcm = wav(packets); }, 3);
// Per packet Discord sends: the transport's AES-256-GCM (rtpsize) and DAVE's frame AES-GCM (davey uses AES-128-GCM
// with a truncated tag; the same order of work) both decrypt a ~100-byte payload. Two decrypts per packet:
const key = randomBytes(32);
const iv = randomBytes(12);
const cipher = createCipheriv("aes-256-gcm", key, iv);
const sealed = Buffer.concat([cipher.update(randomBytes(100)), cipher.final()]);
const tag = cipher.getAuthTag();
const decryptMs = time(() => {
  for (let i = 0; i < 2 * packets.length; i++) {
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    decipher.update(sealed);
    decipher.final();
  }
}, 20);

// Segmentation as the listener does it, the fixture's packets fed as a bot playing it sends them (no gaps: its pauses
// are encoded silence), then the stream's end: three utterances, one per phrase.
const segments: Segment[] = [];
const segmenter = new Segmenter({ onSegment: (segment) => segments.push(segment) });
const segmentMs = time(() => { for (const packet of packets) segmenter.push(packet); }, 1);
segmenter.end("gap");
segmenter.delete();
console.log(JSON.stringify({
  type: "segments", result: segments.length === FIXTURE_PHRASES.length ? "PASS" : "FAIL", expected: FIXTURE_PHRASES.length,
  segments: segments.map((s) => ({ ended: s.ended, seconds: s.ms / 1000, speechSeconds: s.speechMs / 1000 })),
}));

console.log(JSON.stringify({
  type: "offline", packets: packets.length, speechSeconds: Math.round(seconds * 100) / 100, oggBytes: ogg.length, wavBytes: pcm.length,
  cpuMsPerSpeechSecond: {
    oggMux: Math.round((oggMs / seconds) * 1000) / 1000,
    segmentWithLevels: Math.round((segmentMs / seconds) * 1000) / 1000,
    wavDecode: Math.round((wavMs / seconds) * 1000) / 1000,
    decryptTwicePerPacket: Math.round((decryptMs / seconds) * 1000) / 1000,
  },
}));

const out = process.argv.includes("--out") ? process.argv[process.argv.indexOf("--out") + 1] : null;
if (out) {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "remuxed.ogg"), ogg);
  writeFileSync(join(out, "decoded.wav"), pcm);
  console.log(JSON.stringify({ type: "wrote", files: [join(out, "remuxed.ogg"), join(out, "decoded.wav")] }));
}

const camelRun = camelRunFromEnv();
if (camelRun) {
  const agents = new Agents(camelRun);
  for (const [i, segment] of segments.entries()) {
    const at = Date.now();
    const result = await agents.transcriptions.create({ file: new Blob([new Uint8Array(oggOpus(segment.packets))], { type: "audio/ogg" }), context: { spike: "voice-offline" } });
    console.log(JSON.stringify({ type: "transcribed", segment: i, ms: Date.now() - at, text: result.text, expected: FIXTURE_PHRASES[i], seconds: result.durationSeconds, costUsd: result.costUsd }));
  }
  for (const [format, file] of [["ogg", ogg], ["wav", pcm]] as const) {
    const at = Date.now();
    const result = await agents.transcriptions.create({ file: new Blob([new Uint8Array(file)], { type: `audio/${format}` }), context: { spike: "voice-offline" } });
    console.log(JSON.stringify({ type: "transcribed", format, bytes: file.length, ms: Date.now() - at, text: result.text, seconds: result.durationSeconds, costUsd: result.costUsd, model: result.model, expected: FIXTURE_PHRASES.join(" ") }));
  }
} else {
  console.log(JSON.stringify({ type: "transcribed", skipped: "no CAMELAI_API_KEY / CAMELRUN_API_KEY" }));
}
