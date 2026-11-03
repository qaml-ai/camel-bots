import { translate as translateText } from "@/i18n";
/**
 * A live voice test (src/pages/bot/preview/voice-panel.tsx): the browser is the call of a camelRun voice session, over
 * its socket (camelRun's docs/guides/voice-calls.md, "From a browser"). The microphone goes in as 20 ms frames of 48 kHz
 * mono 16-bit PCM (`[2][1920 bytes]`); the bot's speech comes out the same way once asked for (`{"type":"config",
 * "audio":"pcm"}`), and is played as it comes. camelRun cuts and transcribes what is said (its own turn-taking and
 * transcription, as live) and tells each utterance; the page has the bot's code answer it (POST …/heard).
 */

export const RATE = 48_000;
export const FRAME = 960;
const PCM = 2;

/** An utterance or speech event from the socket. */
export type CallEvent =
  | { type: "ready" }
  | { type: "utterance"; speakerId: string; seq: number; text: string; startedAt: number; endedAt: number; transcriptMs?: number; turnCommitMs?: number }
  | { type: "speech"; state: "started"; speechId: string; latencyMs?: number; startedAt?: number }
  | { type: "speech"; state: "ended"; speechId: string; reason: string; by?: string; seconds?: number }
  | { type: "error"; message?: string };

/** Samples at `from` Hz as `to` Hz (linear): browsers may not give the rate asked for. */
export function resample(input: Float32Array, from: number, to: number): Float32Array {
  if (from === to) return input;
  const out = new Float32Array(Math.max(0, Math.round(input.length * to / from)));
  for (let i = 0; i < out.length; i++) {
    const at = i * from / to, low = Math.floor(at), high = Math.min(low + 1, input.length - 1);
    out[i] = (input[low] ?? 0) + ((input[high] ?? 0) - (input[low] ?? 0)) * (at - low);
  }
  return out;
}

/** Frames the microphone's samples into 20 ms PCM messages (`[2][1920 bytes]`), keeping what is left for the next. */
export class Framer {
  private carry = new Float32Array(0);
  push(samples: Float32Array): Uint8Array[] {
    const all = new Float32Array(this.carry.length + samples.length);
    all.set(this.carry);
    all.set(samples, this.carry.length);
    const frames: Uint8Array[] = [];
    let at = 0;
    for (; at + FRAME <= all.length; at += FRAME) {
      const message = new Uint8Array(1 + FRAME * 2);
      const view = new DataView(message.buffer);
      message[0] = PCM;
      for (let i = 0; i < FRAME; i++) view.setInt16(1 + i * 2, Math.max(-32_768, Math.min(32_767, Math.round(all[at + i]! * 32_767))), true);
      frames.push(message);
    }
    this.carry = all.slice(at);
    return frames;
  }
}

/** The bot's speech from the socket, as samples: a PCM message (`[2][16-bit LE samples]`), else null. */
export function speechSamples(message: ArrayBuffer): Float32Array | null {
  const bytes = new Uint8Array(message);
  if (bytes[0] !== PCM || bytes.length < 3) return null;
  const view = new DataView(message, 1);
  const out = new Float32Array((bytes.length - 1) >> 1);
  for (let i = 0; i < out.length; i++) out[i] = view.getInt16(i * 2, true) / 32_768;
  return out;
}

const WORKLETS = `
class Capture extends AudioWorkletProcessor {
  process(inputs) { const channel = inputs[0] && inputs[0][0]; if (channel) this.port.postMessage(channel.slice(0)); return true; }
}
registerProcessor("camel-capture", Capture);
class Play extends AudioWorkletProcessor {
  constructor() { super(); this.queue = []; this.offset = 0; this.port.onmessage = (event) => { if (event.data === "clear") { this.queue = []; this.offset = 0; } else this.queue.push(event.data); }; }
  process(_inputs, outputs) {
    const out = outputs[0][0]; let i = 0;
    while (i < out.length && this.queue.length) {
      const buffer = this.queue[0]; const n = Math.min(out.length - i, buffer.length - this.offset);
      out.set(buffer.subarray(this.offset, this.offset + n), i); i += n; this.offset += n;
      if (this.offset >= buffer.length) { this.queue.shift(); this.offset = 0; }
    }
    for (; i < out.length; i++) out[i] = 0;
    for (let c = 1; c < outputs[0].length; c++) outputs[0][c].set(out);
    return true;
  }
}
registerProcessor("camel-play", Play);
`;

/**
 * A call: the microphone to the socket, the socket's speech to the speakers, its events to `onEvent`. `stop` hangs up
 * (camelRun ends the session once nobody is in it; the page also ends it).
 */
export async function startCall(url: string, speakerId: string, onEvent: (event: CallEvent) => void, onClosed: (why: string) => void) {
  const mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
  const context = new AudioContext({ sampleRate: RATE });
  const module = URL.createObjectURL(new Blob([WORKLETS], { type: "text/javascript" }));
  await context.audioWorklet.addModule(module);
  URL.revokeObjectURL(module);
  const capture = new AudioWorkletNode(context, "camel-capture");
  const player = new AudioWorkletNode(context, "camel-play", { outputChannelCount: [2] });
  context.createMediaStreamSource(mic).connect(capture);
  player.connect(context.destination);
  const socket = new WebSocket(url);
  socket.binaryType = "arraybuffer";
  const framer = new Framer();
  let closed = false;
  socket.onopen = () => {
    socket.send(JSON.stringify({ type: "config", audio: "pcm" }));
    socket.send(JSON.stringify({ type: "speaker", id: speakerId }));
  };
  capture.port.onmessage = (event: MessageEvent<Float32Array>) => {
    if (socket.readyState !== WebSocket.OPEN) return;
    for (const frame of framer.push(resample(event.data, context.sampleRate, RATE))) socket.send(frame);
  };
  socket.onmessage = (event) => {
    if (typeof event.data === "string") {
      const parsed = JSON.parse(event.data) as CallEvent;
      // Its speech stopped short (someone talked over it): what is still queued here is not played either.
      if (parsed.type === "speech" && parsed.state === "ended" && parsed.reason === "interrupted") player.port.postMessage("clear");
      onEvent(parsed);
      return;
    }
    const samples = speechSamples(event.data as ArrayBuffer);
    if (samples) player.port.postMessage(resample(samples, RATE, context.sampleRate));
  };
  const stop = (why = "hung up") => {
    if (closed) return;
    closed = true;
    try { socket.close(1000); } catch {}
    for (const track of mic.getTracks()) track.stop();
    void context.close().catch(() => {});
    onClosed(why);
  };
  socket.onclose = (event) => stop(event.code === 4009 ? "another tab has this call" : event.code === 1000 ? "hung up" : translateText("the call dropped ({value1})", { value1: String(event.code) }));
  socket.onerror = () => stop("the call couldn't connect");
  return { stop };
}
