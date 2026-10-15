/**
 * The listener: joins a guild voice channel (deafened: no; muted: yes), and for each person's utterance (a run of their
 * audio ended by `silenceMs` without a packet, or cut at `maxMs`) makes an Ogg Opus (or WAV) file and has camelRun
 * transcribe it, printing one JSON line: who spoke, how long, the text and the latency. Without a camelRun key it
 * prints the utterance's length and size instead.
 *
 *   VOICE_BOT_TOKEN=… GUILD=… CHANNEL=… [CAMELRUN_API_KEY=…] node --experimental-strip-types listen.ts
 *
 * Optional: VOICE_FORMAT=ogg|wav (ogg), VOICE_SILENCE_MS (800), VOICE_SECONDS (run this long, then leave; default until
 * Ctrl-C), VOICE_SAVE_DIR (keep each utterance's file), VOICE_DEBUG=1 (@discordjs/voice's debug lines, DAVE's among
 * them), VOICE_LANGUAGE (e.g. en).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { EndBehaviorType, VoiceConnectionStatus, entersState, generateDependencyReport, joinVoiceChannel, type VoiceConnection } from "@discordjs/voice";
import { Agents } from "@camelai/run";
import { oggOpus, packetSamples, wav } from "./audio.ts";
import { MiniGateway, safeDebug } from "./gateway.ts";

const SILENCE_FRAME = Buffer.from([0xf8, 0xff, 0xfe]);

export interface Utterance {
  user: string;
  /** Seconds of audio (from the packets' own durations: pauses shorter than silenceMs are not in it). */
  seconds: number;
  packets: number;
  bytes: number;
  format: "ogg" | "wav";
  /** Why it ended: silence, cut at maxMs, or the stream broke (a DAVE decryption failure, usually). */
  ended: "silence" | "max" | "error";
  text?: string;
  language?: string | null;
  costUsd?: number;
  /** Last packet → the stream's end (the silence wait), → the transcript. */
  silenceWaitMs: number;
  encodeMs: number;
  transcribeMs?: number;
  totalMs?: number;
  error?: string;
}

export interface ListenOptions {
  token: string;
  guild: string;
  channel: string;
  format?: "ogg" | "wav";
  silenceMs?: number;
  minMs?: number;
  maxMs?: number;
  saveDir?: string;
  language?: string;
  debug?: boolean;
  camelRun?: { apiKey: string; url: string } | null;
  log?: (line: string) => void;
  onUtterance?: (utterance: Utterance) => void;
}

export interface Listening {
  connection: VoiceConnection;
  gateway: MiniGateway;
  stats: { packets: number; utterances: number; streamErrors: number; decryptFailures: number; speakingStarts: number };
  /** Utterances being transcribed now. */
  pending: Set<Promise<void>>;
  leave(): Promise<void>;
}

export async function listen(options: ListenOptions): Promise<Listening> {
  const log = options.log ?? ((line: string) => console.error(`[listen ${new Date().toISOString()}] ${line}`));
  const format = options.format ?? "ogg";
  const silenceMs = options.silenceMs ?? 800;
  const minMs = options.minMs ?? 300;
  const maxMs = options.maxMs ?? 30_000;
  const agents = options.camelRun ? new Agents({ apiKey: options.camelRun.apiKey, url: options.camelRun.url }) : null;
  if (options.saveDir) mkdirSync(options.saveDir, { recursive: true });

  const gateway = new MiniGateway(options.token, log);
  await gateway.connect();
  await gateway.guild(options.guild);

  const connection = joinVoiceChannel({
    guildId: options.guild, channelId: options.channel, adapterCreator: gateway.adapter(options.guild),
    selfDeaf: false, selfMute: true, debug: true,
    // Its own group: in one process with the speaker (check.ts), the default group would hand the speaker this
    // connection (one per guild and group), and it would play into the listener's own call.
    group: "listener",
  });
  const stats = { packets: 0, utterances: 0, streamErrors: 0, decryptFailures: 0, speakingStarts: 0 };
  connection.on("debug", (line) => {
    if (/Failed to decrypt/.test(line)) stats.decryptFailures++;
    const safe = safeDebug(line);
    if (safe && (options.debug || /dave|transition|epoch|mls/i.test(safe))) log(`voice debug: ${safe}`);
  });
  connection.on("stateChange", (from, to) => {
    log(`voice connection ${from.status} -> ${to.status}`);
    const networking = (to as { networking?: { state: { code: number; dave?: { protocolVersion: number } } } }).networking;
    if (to.status === VoiceConnectionStatus.Ready && networking) log(`DAVE protocol version: ${networking.state.dave?.protocolVersion ?? "none (no DAVE session)"}`);
  });
  connection.on("error", (error) => log(`voice connection error: ${error.message}`));
  await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  log(`listening in ${options.guild}/${options.channel}, ${format}, silence ${silenceMs} ms`);

  const pending = new Set<Promise<void>>();
  const active = new Set<string>();
  const receiver = connection.receiver;

  const finish = (user: string, packets: Buffer[], lastPacketAt: number, ended: Utterance["ended"]) => {
    const samples = packets.reduce((sum, packet) => sum + packetSamples(packet), 0);
    if (samples / 48 < minMs) return;
    stats.utterances++;
    const job = (async () => {
      const endedAt = Date.now();
      const file = format === "ogg" ? oggOpus(packets) : wav(packets);
      const encodedAt = Date.now();
      const utterance: Utterance = {
        user, seconds: Math.round(samples / 480) / 100, packets: packets.length, bytes: file.length, format, ended,
        silenceWaitMs: endedAt - lastPacketAt, encodeMs: encodedAt - endedAt,
      };
      if (options.saveDir) writeFileSync(join(options.saveDir, `${encodedAt}-${user}.${format}`), file);
      if (agents) {
        try {
          const result = await agents.transcriptions.create({
            file: new Blob([new Uint8Array(file)], { type: format === "ogg" ? "audio/ogg" : "audio/wav" }), context: { spike: "voice" },
            ...(options.language ? { language: options.language } : {}),
          });
          utterance.text = result.text;
          utterance.language = result.language;
          utterance.costUsd = result.costUsd;
        } catch (error) {
          utterance.error = (error as Error).message;
        }
        utterance.transcribeMs = Date.now() - encodedAt;
        utterance.totalMs = Date.now() - lastPacketAt;
      }
      options.onUtterance?.(utterance);
    })();
    pending.add(job);
    void job.finally(() => pending.delete(job));
  };

  const capture = (user: string) => {
    active.add(user);
    const stream = receiver.subscribe(user, { end: { behavior: EndBehaviorType.AfterSilence, duration: silenceMs } });
    let packets: Buffer[] = [];
    let samples = 0;
    let lastPacketAt = Date.now();
    stream.on("data", (packet: Buffer) => {
      stats.packets++;
      if (packet.equals(SILENCE_FRAME)) return;
      packets.push(packet);
      samples += packetSamples(packet);
      lastPacketAt = Date.now();
      // A long monologue goes in pieces, each transcribed as it ends (product code: an event per piece).
      if (samples / 48 >= maxMs) { finish(user, packets, lastPacketAt, "max"); packets = []; samples = 0; }
    });
    stream.once("end", () => { active.delete(user); finish(user, packets, lastPacketAt, "silence"); });
    // @discordjs/voice destroys the stream when a packet won't decrypt (DAVE: often around a key transition); the
    // next packet's speaking start subscribes again.
    stream.once("error", (error) => {
      stats.streamErrors++;
      log(`stream error for ${user}: ${error.message}`);
      active.delete(user);
      finish(user, packets, lastPacketAt, "error");
    });
  };

  receiver.speaking.on("start", (user) => {
    stats.speakingStarts++;
    if (!active.has(user)) capture(user);
  });

  return {
    connection, gateway, stats, pending,
    async leave() {
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      await Promise.allSettled([...pending]);
      gateway.close();
    },
  };
}

/** CPU (% of one core) and memory every `everyMs`, for sizing a listened call. */
export function sampleUsage(everyMs: number, log: (line: string) => void, extra: () => object = () => ({})) {
  let cpu = process.cpuUsage();
  let at = performance.now();
  const timer = setInterval(() => {
    const used = process.cpuUsage(cpu);
    const elapsed = performance.now() - at;
    cpu = process.cpuUsage();
    at = performance.now();
    const memory = process.memoryUsage();
    log(JSON.stringify({
      type: "usage", cpuPercent: Math.round(((used.user + used.system) / 1000 / elapsed) * 1000) / 10,
      rssMb: Math.round(memory.rss / 1e6), heapMb: Math.round(memory.heapUsed / 1e6), externalMb: Math.round(memory.external / 1e6), ...extra(),
    }));
  }, everyMs);
  timer.unref();
  return () => clearInterval(timer);
}

export function camelRunFromEnv(env = process.env) {
  const apiKey = env.CAMELAI_API_KEY ?? env.CAMELRUN_API_KEY;
  return apiKey ? { apiKey, url: env.CAMELRUN_URL ?? env.CAMELAI_BASE_URL ?? "https://run.camelai.com" } : null;
}

export function required(name: string): string {
  const value = process.env[name];
  if (!value) { console.error(`${name} is not set`); process.exit(2); }
  return value;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  console.error(generateDependencyReport());
  const camelRun = camelRunFromEnv();
  if (!camelRun) console.error("No CAMELAI_API_KEY / CAMELRUN_API_KEY: utterances are measured, not transcribed.");
  const session = await listen({
    token: required("VOICE_BOT_TOKEN"), guild: required("GUILD"), channel: required("CHANNEL"),
    format: process.env.VOICE_FORMAT === "wav" ? "wav" : "ogg", silenceMs: Number(process.env.VOICE_SILENCE_MS ?? 800),
    saveDir: process.env.VOICE_SAVE_DIR, debug: process.env.VOICE_DEBUG === "1", language: process.env.VOICE_LANGUAGE, camelRun,
    onUtterance: (utterance) => console.log(JSON.stringify({ type: "utterance", ...utterance })),
  });
  const stop = sampleUsage(30_000, (line) => console.log(line), () => session.stats);
  const leave = async () => { stop(); await session.leave(); process.exit(0); };
  process.once("SIGINT", leave);
  process.once("SIGTERM", leave);
  if (process.env.VOICE_SECONDS) setTimeout(leave, Number(process.env.VOICE_SECONDS) * 1000);
}
