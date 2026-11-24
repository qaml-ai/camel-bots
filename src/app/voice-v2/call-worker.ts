import { deferred } from "./deferred.ts";
import { parentPort, workerData } from "node:worker_threads";
import { MediaSession } from "./media/media.ts";
import { discordVoice } from "./media/discord.ts";
import { Mixer } from "./media/mixer.ts";
import { BargeInGuard } from "./media/echo-guard.ts";
import { Jukebox, type AudioSource } from "./media/jukebox.ts";
import { assemble, Recorder, type RecordingTracks } from "./media/recorder.ts";
import { safeError, sanitizeDiagnostic } from "./media/diagnostic.ts";
import type { Playback, VoiceCredentials, VoiceTransport } from "./media/contracts.ts";
import type { Cut } from "./media/audio.ts";
import { OpenAIPeer } from "./openai-peer.ts";
import { ElevenLabsPeer, type ElevenLabsConnection } from "./elevenlabs-peer.ts";
import type { Peer, PeerEvent } from "./peer.ts";

export type Settings = { speak: boolean; bargeIn: boolean; speakers: Record<string, string>; ignore: string[]; session?: string; provider?: "openai" | "elevenlabs" };
export type Utterance = { text: string; user: string | null; at: number; startedAt: number };
export type Command =
  | { op: "offer" }
  | { op: "answer"; sdp: string }
  | ({ op: "connect_signed_url" } & ElevenLabsConnection)
  | { op: "note"; text: string }
  | { op: "connect" | "update"; credentials: VoiceCredentials }
  | { op: "people"; speakers: Settings["speakers"]; ignore: string[] }
  | { op: "say"; pcm: Uint8Array; text: string; interrupt?: boolean }
  | { op: "prompt"; instructions: string; interrupt?: boolean }
  | { op: "stop" | "close" | "recordStop" }
  | { op: "play"; source: AudioSource; options: Parameters<Jukebox["add"]>[1] }
  | { op: "audio"; action?: "pause" | "resume" | "skip" | "stop"; volume?: number }
  | { op: "recordStart"; startedAt: number; tracks: RecordingTracks; maxMinutes: number; maxBytes: number }
  | { op: "attribution"; text: string; seq: number }
  | { op: "identify"; session: string; provider: "openai" | "elevenlabs" }
  | { op: "metrics" };
export type Recorded = ReturnType<typeof assemble> & { reason: "stopped" | "max_duration" | "max_size" };

class Frames implements AsyncIterable<Uint8Array> {
  private readonly frames: Uint8Array[] = [];
  private wake?: () => void;
  private ended = false;
  push(frame: Uint8Array) { if (!this.ended) { this.frames.push(frame); this.wake?.(); } }
  end() { this.ended = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      const frame = this.frames.shift();
      if (frame) yield frame;
      else if (this.ended) return;
      else await new Promise<void>(resolve => { this.wake = resolve; });
    }
  }
}

const port = parentPort!;
const settings = workerData as Settings;
const log = (type: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ type, ...fields }));
let media: MediaSession | undefined;
const opened = deferred<void>();
let closing = false;
let response: { frames: Frames; playback: Playback } | undefined;
let discardResponse = false;
let responseActive = false;
let say: Playback | undefined;
let speechQueue: Array<Extract<Command, { op: "say" }>> = [];
let spoken: string[] = [];
let speaking = "";
const numbered = new Map<string, number>();
const active = new Map<string, { start: number; last: number }>();
const activity: Array<{ user: string; start: number; last: number }> = [];
const windows = new Map<string, { start: number; end?: number }>();
const utterances: Utterance[] = [];
let recorder: Recorder | undefined;
let recordingTracks: RecordingTracks = "mixed";
let recordTimer: ReturnType<typeof setTimeout> | undefined;
let chunks: Uint8Array[] = [];
let sourceId = 0;
const sources = new Map<number, ReturnType<typeof deferred<Uint8Array>>>();

function lost(reason: string) { if (!closing) port.postMessage({ type: "lost", reason }); }

function stopPlayback() {
  const stopped = Boolean(response || say || speechQueue.length);
  discardResponse = true;
  response?.frames.end();
  response?.playback.stop();
  response = undefined;
  speechQueue = [];
  say?.stop();
  say = undefined;
  guard.clear();
  media?.resume();
  jukebox.duck(false);
  return stopped;
}

const guard = new BargeInGuard({}, {
  speaking: () => Boolean(response || say),
  spoken: () => [...spoken, speaking],
  stop: () => { stopPlayback(); },
  resume: () => { media?.resume(); if (!guard.pausing) { response?.playback.resume?.(); say?.resume?.(); } },
});

let peer: Peer | undefined;
let openai: OpenAIPeer | undefined;

function playFrame(frame: Uint8Array) {
  if (!settings.speak || !media || discardResponse || say) return;
  // The canary's latency: from the last speaker's last packet to the first frame of the model's answer that plays.
  if (firstAudioPending && lastSpeechEnd !== undefined) {
    firstAudioPending = false;
    const firstAudioAt = Date.now();
    const ms = firstAudioAt - lastSpeechEnd;
    if (ms >= 0 && ms <= 60_000) {
      firstAudioMs.push(ms);
      log("voice_v2_first_audio_ms", { call: settings.session, provider: settings.provider, ms, ...(currentResponse ? { response: currentResponse } : {}) });
      port.postMessage({
        type: "turn",
        turn: {
          id: currentResponse ? `${settings.session ?? "v2"}:${currentResponse}` : `${settings.session ?? "v2"}:${firstAudioAt}:${firstAudioMs.length}`,
          speechEndAt: lastSpeechEnd,
          askedAt: responseCreatedAt ?? firstAudioAt,
          firstAudioAt,
          ms,
        },
      });
    }
  }
  if (!response) {
    const frames = new Frames();
    jukebox.duck(true);
    const playback = media.play(frames, () => {});
    response = { frames, playback };
    if (guard.pausing) playback.pause?.();
    void playback.done.then(result => {
      frames.end();
      if (result === "error") lost("Discord response playback failed");
      if (response?.frames === frames) { response = undefined; jukebox.duck(false); sayNext(); }
    });
  }
  response.frames.push(frame);
}

const mixer = new Mixer(pcm => peer?.sendAudio(pcm));
const jukebox = new Jukebox({
  player: () => media,
  async open(source, signal) {
    let bytes: Uint8Array;
    if ("bytes" in source) bytes = source.bytes;
    else {
      const id = ++sourceId;
      const pending = deferred<Uint8Array>();
      sources.set(id, pending);
      const abort = () => pending.reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
      port.postMessage({ type: "source", id, url: source.url });
      try { bytes = await pending.promise; }
      finally { sources.delete(id); signal.removeEventListener("abort", abort); }
    }
    return (async function* () { yield bytes; })();
  },
  event: event => log(`voice_audio_${event.type}`, { track: event.track.id, ...("reason" in event ? { reason: event.reason } : {}) }),
  active: () => {},
  log,
});

function sayNext() {
  if (!media || response || say) return;
  const next = speechQueue.shift();
  if (!next) return;
  jukebox.duck(true);
  const playback = media.play((async function* () { yield next.pcm; })(), () => {}, next.pcm.byteLength / 48);
  say = playback;
  speaking = next.text;
  void playback.done.then(result => {
    if (result === "error") lost("Discord speech playback failed");
    if (result === "done") {
      peer?.note("[You said this aloud just now, as the bot's code had you say it] " + next.text);
      spoken = [next.text];
    }
    if (say === playback) {
      say = undefined;
      speaking = "";
      jukebox.duck(false);
      sayNext();
    }
  }).catch(() => lost("The voice peer could not receive the speech note"));
}

function heardSpeaker(user: string) {
  const now = Date.now();
  const previous = active.get(user);
  if (previous && now - previous.last <= 100) previous.last = now;
  else {
    const entry = { user, start: now, last: now };
    active.set(user, entry);
    activity.push(entry);
  }
}

function speakingNote() {
  const now = Date.now();
  for (const [user, span] of active) if (now - span.last > 100) {
    active.delete(user);
    // Speech that ends while the bot answers is barge-in, not the question the next answer measures from.
    if (!responseActive && !response) { lastSpeechEnd = span.last; firstAudioPending = true; }
  }
  const speakers = [...active.keys()].sort();
  const key = speakers.join(",");
  if (key === lastSpeakers) return;
  lastSpeakers = key;
  if (!speakers.length) return;
  const names = speakers.map(user => {
    if (!numbered.has(user)) numbered.set(user, numbered.size + 1);
    return settings.speakers[user] || `Speaker ${numbered.get(user)}`;
  });
  peer?.note(`[${names.join(" and ")}${names.length > 1 ? ", at once" : ""}]`);
}
let lastSpeakers = "";
let lastSpeechEnd: number | undefined;
let firstAudioPending = false;
let currentResponse: string | undefined;
let responseCreatedAt: number | undefined;
const firstAudioMs: number[] = [];
let noteTimer: ReturnType<typeof setInterval> | undefined;

function onEvent(event: PeerEvent) {
  const { type, item_id: item, transcript } = event;
  if (type === "error") {
    const err = event.error;
    log("voice_openai_event_error", {
      call: settings.session,
      provider: settings.provider,
      ...(err?.code ? { code: err.code } : {}),
      ...(err?.type ? { errorType: err.type } : {}),
      ...(err?.param ? { param: err.param } : {}),
      ...(typeof err?.message === "string" ? { message: sanitizeDiagnostic(err.message, 300) } : {}),
    });
  }
  if (type === "tool_text_written") log("voice_elevenlabs_tool_text_written");
  if (type === "audio.complete") response?.frames.end();
  if (type === "interruption") {
    responseActive = false;
    stopPlayback();
  }
  if (type === "response.created") {
    responseActive = true;
    currentResponse = event.response?.id;
    responseCreatedAt = Date.now();
    response?.frames.end();
    discardResponse = !settings.speak;
    speaking = "";
  }
  if (type === "response.done") {
    responseActive = false;
    if (event.response?.status === "failed") {
      const details = event.response.status_details;
      log("voice_response_failed", {
        call: settings.session,
        response: event.response.id,
        ...(details?.type ? { detailType: details.type } : {}),
        ...(details?.reason ? { reason: details.reason } : {}),
        ...(details?.error?.code ? { code: details.error.code } : {}),
        ...(details?.error?.message ? { message: sanitizeDiagnostic(details.error.message, 300) } : {}),
      });
    }
  }
  if (type.startsWith("output_audio_buffer.")) {
    log(type, { response: event.response_id });
    if (type === "output_audio_buffer.stopped" || type === "output_audio_buffer.cleared") {
      discardResponse = true;
      response?.frames.end();
    }
  }
  if (type === "response.output_audio_transcript.delta") speaking += event.delta ?? "";
  if (type === "response.output_audio_transcript.done") {
    spoken = [transcript ?? speaking];
    speaking = "";
  }
  if (type === "input_audio_buffer.speech_started" && item) {
    windows.set(item, { start: Date.now() - 100 });
  }
  if (type === "input_audio_buffer.speech_stopped" && item) {
    const window = windows.get(item);
    if (window) window.end = Date.now();
  }
  if (type === "user_transcript" && transcript?.trim()) {
    const window = event.startedAt === undefined ? undefined : { start: event.startedAt, end: event.endedAt };
    const utterance = attribute(transcript, window);
    port.postMessage({ type: "transcript", utterance });
  }
  if (type === "conversation.item.input_audio_transcription.completed" && transcript?.trim()) {
    const window = item ? windows.get(item) : undefined;
    if (item) windows.delete(item);
    utterances.push(attribute(transcript, window));
  }
}

function attribute(transcript: string, window?: { start: number; end?: number }): Utterance {
  const now = Date.now();
  const at = window?.end ?? now;
  const users = window ? [...new Set(activity.filter(span => span.start <= at && span.last >= window.start).map(span => span.user))] : [];
  const user = users.length === 1 ? users[0] : null;
  if (guard.pausing) {
    for (const speaker of users) guard.heard(speaker, transcript, true);
  } else if (users.length && settings.bargeIn && response) {
    // A transcript can arrive before the local pause threshold on very short speech.
    for (const speaker of users) { guard.candidate(speaker, 0); guard.heard(speaker, transcript, true); }
  }
  const oldest = Math.min(...[...windows.values()].map(window => window.start), now - 100);
  while (activity[0] && activity[0].last < oldest) activity.shift();
  return { text: transcript.trim(), user, at, startedAt: window?.start ?? at };
}

function finishRecording(reason: Recorded["reason"]): Recorded {
  if (!recorder) throw new Error("The call isn't recording");
  clearTimeout(recordTimer);
  media?.configure({ record: false });
  const last = recorder.chunk(true);
  if (last) chunks.push(last);
  recorder.close();
  recorder = undefined;
  const held = chunks;
  chunks = [];
  return { ...assemble(held, recordingTracks), reason };
}

function maybeFinishRecording() {
  const reason = recorder?.full();
  if (reason) port.postMessage({ type: "recording", recording: finishRecording(reason) });
}

function connect(credentials: VoiceCredentials) {
  const discord = discordVoice();
  const transport: VoiceTransport = {
    connect(grant, handlers) {
      const eligible = (user: string) => user !== credentials.userId && !settings.ignore.includes(user);
      return discord.connect(grant, {
        ...handlers,
        speaking(user) {
          if (!(peer instanceof ElevenLabsPeer) || !eligible(user)) return;
          // Announce the speaker as soon as Discord maps the SSRC, before its first audio reaches the mixer.
          heardSpeaker(user);
          speakingNote();
        },
        packet(user, packet, gap) {
          if (eligible(user)) heardSpeaker(user);
          handlers.packet(user, packet, gap);
        },
      });
    },
  };
  media = new MediaSession(transport, credentials, {
    silenceMs: 500, ignoreUserIds: settings.ignore, live: true, bargeIn: settings.bargeIn, bargeInMinMs: guard.policy.minMs, bargeInPause: true,
  }, {
    ready: () => opened.resolve(),
    lost,
    diagnostic: (type, fields) => log(type, fields),
    speechStart: () => {},
    bargeIn: (user, ms) => { if (!guard.candidate(user, ms)) queueMicrotask(() => media?.resume()); },
    speechProgress: (user, ms) => guard.progress(user, ms),
    pcm: (user, frame) => mixer.push(user, frame),
    drop: user => mixer.quiet(user),
    cut: (cut: Cut) => { mixer.quiet(cut.speaker); guard.ended(cut.speaker, cut.seconds * 1000); },
    recorded: packets => {
      if (!recorder) return;
      recorder.add(packets);
      if (recorder.due()) {
        const chunk = recorder.chunk();
        if (chunk) chunks.push(chunk);
      }
      if (recorder.full()) queueMicrotask(maybeFinishRecording);
    },
  });
  noteTimer = setInterval(() => {
    try { speakingNote(); } catch { lost("The voice peer could not receive a speaker note"); }
  }, 20);
  return opened.promise;
}

async function execute(command: Command) {
  switch (command.op) {
    case "offer":
      peer = openai = new OpenAIPeer(playFrame, onEvent, lost);
      return openai.offer();
    case "answer": return openai!.answer(command.sdp);
    case "connect_signed_url": {
      const elevenlabs = new ElevenLabsPeer(command, playFrame, onEvent, lost, (type, fields) => log(type, { call: settings.session, ...fields }));
      peer = elevenlabs;
      return elevenlabs.connect();
    }
    case "note": peer?.note(command.text); return;
    case "identify": settings.session = command.session; settings.provider = command.provider; return;
    case "metrics": return { firstAudioMs: [...firstAudioMs] };
    case "connect": return connect(command.credentials);
    case "update": media?.update(command.credentials); return;
    case "people":
      settings.speakers = command.speakers;
      settings.ignore = command.ignore;
      media?.configure({ ignoreUserIds: settings.ignore });
      return;
    case "attribution": {
      const indexed = utterances[command.seq - 1];
      return indexed?.text === command.text ? indexed : null;
    }
    case "stop": {
      if (responseActive) peer?.cancel?.();
      const stopped = stopPlayback();
      return { stopped: stopped || responseActive };
    }
    case "say":
      if (command.interrupt) { if (responseActive) peer?.cancel?.(); stopPlayback(); }
      speechQueue.push(command);
      sayNext();
      return { queued: speechQueue.length + (say ? 1 : 0) };
    case "prompt":
      if (command.interrupt) { if (responseActive) peer?.cancel?.(); stopPlayback(); }
      peer?.prompt(command.instructions);
      return { queued: 1 };
    case "play": {
      const { track, position } = jukebox.add(command.source, command.options);
      return { track: track.id, position };
    }
    case "audio":
      if (command.volume !== undefined) jukebox.setVolume(command.volume);
      return command.action ? jukebox[command.action]() : jukebox.state();
    case "recordStart":
      if (recorder) throw new Error("The call is already recording");
      recordingTracks = command.tracks;
      recorder = new Recorder(command);
      media?.configure({ record: true });
      recordTimer = setTimeout(maybeFinishRecording, Math.max(0, command.startedAt + command.maxMinutes * 60_000 - Date.now()));
      return;
    case "recordStop": return finishRecording("stopped");
    case "close":
      closing = true;
      clearInterval(noteTimer);
      const recording = recorder && finishRecording("stopped");
      stopPlayback();
      jukebox.close();
      mixer.close();
      guard.close();
      await Promise.all([peer?.close(), media?.close("end")]);
      return recording;
  }
}

port.on("message", (message: { id: number; command: Command } | { source: number; bytes?: Uint8Array; error?: string }) => {
  if ("source" in message) {
    const pending = sources.get(message.source);
    if (message.bytes) pending?.resolve(message.bytes);
    else pending?.reject(new Error(message.error ?? "Audio download failed"));
    return;
  }
  void execute(message.command).then(
    result => port.postMessage({ type: "result", id: message.id, result }),
    error => {
      const sanitized = sanitizeDiagnostic(error);
      log("voice_worker_command_failed", { op: message.command.op, call: settings.session, provider: settings.provider, error: sanitized });
      const detail = message.command.op === "audio" || message.command.op === "play"
        ? (error as Error).message
        : `Voice worker (${message.command.op}): ${sanitized}`;
      port.postMessage({ type: "result", id: message.id, error: safeError(error), detail });
    },
  );
});
