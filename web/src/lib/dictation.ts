import { DICTATION_LIMITS } from "@shared/dictation";

/**
 * A person's voice, as a WAV the server can transcribe (POST /api/dictation): the microphone's samples, kept in memory
 * until they stop, then 16 kHz mono. The same in every browser (Safari's MediaRecorder makes its own format). The
 * microphone is let go as soon as recording ends.
 */
export const MAX_DICTATION_SECONDS = DICTATION_LIMITS.seconds;

const MIC_WAIT_MS = 3_000;

const CAPTURE = `registerProcessor("camel-dictation", class extends AudioWorkletProcessor {
  process(inputs) { const channel = inputs[0] && inputs[0][0]; if (channel) this.port.postMessage(channel.slice(0)); return true; }
});`;

export const canDictate = () => typeof window !== "undefined" && !!navigator.mediaDevices?.getUserMedia && "AudioContext" in window && "AudioWorkletNode" in window;

export interface Recording {
  /** The microphone off, and what it heard: null when nothing was. */
  stop(): Promise<Blob | null>;
  /** The microphone off, and what it heard dropped. */
  cancel(): void;
}

/** Start recording. Call it right from the click: Safari only starts audio from one. Throws what getUserMedia throws. */
export async function startRecording(): Promise<Recording> {
  const context = new AudioContext();
  void context.resume().catch(() => {});
  let mic: MediaStream | undefined;
  const release = () => {
    for (const track of mic?.getTracks() ?? []) track.stop();
    void context.close().catch(() => {});
  };
  try {
    mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    const module = URL.createObjectURL(new Blob([CAPTURE], { type: "text/javascript" }));
    await context.audioWorklet.addModule(module);
    URL.revokeObjectURL(module);
    const capture = new AudioWorkletNode(context, "camel-dictation");
    const chunks: Float32Array[] = [];
    // Only once sound is flowing does it say it's recording, or the first words are lost: audio can start with a few
    // blocks, then stall while the output device wakes (over a second, seen with no sound card). 20 is about 50 ms.
    const hearing = new Promise<void>((resolve) => {
      capture.port.onmessage = (event: MessageEvent<Float32Array>) => {
        if (chunks.push(event.data) >= 20) resolve();
      };
    });
    // Through to the speakers, which get nothing (the node writes no output): Safari only runs what ends somewhere.
    context.createMediaStreamSource(mic).connect(capture).connect(context.destination);
    if (context.state !== "running") await context.resume();
    await Promise.race([hearing, new Promise((resolve) => setTimeout(resolve, MIC_WAIT_MS))]);
    const rate = context.sampleRate;
    return {
      async stop() {
        release();
        return chunks.length ? new Blob([encodeWav(await downsample(chunks, rate), DICTATION_LIMITS.rate)], { type: "audio/wav" }) : null;
      },
      cancel: release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

/** The samples as one, at the WAV's rate, by the browser's own resampler (which filters, so "s" sounds stay clean). */
async function downsample(chunks: Float32Array[], rate: number): Promise<Float32Array> {
  const samples = new Float32Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    samples.set(chunk, at);
    at += chunk.length;
  }
  const offline = new OfflineAudioContext(1, Math.max(1, Math.round((samples.length * DICTATION_LIMITS.rate) / rate)), DICTATION_LIMITS.rate);
  const buffer = offline.createBuffer(1, samples.length, rate);
  buffer.copyToChannel(samples, 0);
  const source = offline.createBufferSource();
  source.buffer = buffer;
  source.connect(offline.destination);
  source.start();
  return (await offline.startRendering()).getChannelData(0);
}

/** Samples as a 16-bit mono WAV file. */
export function encodeWav(samples: Float32Array, rate: number): ArrayBuffer {
  const file = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(file);
  const text = (at: number, value: string) => [...value].forEach((char, index) => view.setUint8(at + index, char.charCodeAt(0)));
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => view.setInt16(44 + index * 2, Math.max(-1, Math.min(1, sample)) * 32_767, true));
  return file;
}

/**
 * `spoken` put into `text` at `at`, a word apart from what's around it, kept within `max` characters: the new text, where
 * the caret goes after it, and whether some of it didn't fit.
 */
export function withSpoken(text: string, at: number, spoken: string, max: number): { text: string; caret: number; cut: boolean } {
  const before = at > 0 && !/\s/.test(text[at - 1]!) ? " " : "";
  const after = at < text.length && !/[\s.,!?;:]/.test(text[at]!) ? " " : "";
  const room = Math.max(0, max - text.length - before.length - after.length);
  const words = spoken.slice(0, room);
  if (!words) return { text, caret: at, cut: !!spoken };
  return { text: text.slice(0, at) + before + words + after + text.slice(at), caret: at + before.length + words.length, cut: words.length < spoken.length };
}
