import { deferred } from "./deferred.ts";
import { AUDIO_RATE, Resampler } from "./media/audio-decode.ts";
import { sanitizeDiagnostic } from "./media/diagnostic.ts";
import { Resampler24To16 } from "./media/resample.ts";
import type { Peer, PeerEvent } from "./peer.ts";

export type ElevenLabsConnection = { signedUrl: string; voiceId?: string; language?: string };

// Lifted from qaml-ai/run aa274ab8 src/voice/realtime/elevenlabs.ts (2026-11-14); only imports changed.
const WRITTEN_TOOL = /\b(?:tool_code|default_api|tool_call|ask_agent|stay_silent|contextual_update|system__message_to_speak)\b|:call:|<\/?(?:tool|function|invoke)/i;

function parsePcmRate(format: string | undefined): number | null {
  if (typeof format !== "string") return null;
  const match = /^pcm_(\d+)$/.exec(format.trim().toLowerCase());
  if (!match) return null;
  const rate = Number(match[1]);
  return Number.isInteger(rate) && rate >= 8_000 && rate <= 48_000 ? rate : null;
}

function decodeWsMessage(data: unknown): string {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf8");
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8");
  return String(data);
}

export class ElevenLabsPeer implements Peer {
  private socket!: WebSocket;
  private readonly connection: ElevenLabsConnection;
  private readonly connected = deferred<void>();
  private readonly resampler24To16 = new Resampler24To16();
  private inputRate = 16_000;
  private outputResampler?: Resampler;
  private prevInputSample = 0;
  private ready = false;
  private closed = false;
  private overrideRetried = false;
  private withOverride = false;
  private responding = false;
  private interrupted = false;
  private silence?: ReturnType<typeof setInterval>;
  private lastAudio = 0;
  private startedAt?: number;
  private endedAt?: number;

  private readonly pcm: (frame: Uint8Array) => void;
  private readonly event: (event: PeerEvent) => void;
  private readonly lost: (reason: "max_duration" | "error") => void;
  private readonly log: (type: string, fields: Record<string, unknown>) => void;

  constructor(
    connection: ElevenLabsConnection,
    pcm: ElevenLabsPeer["pcm"],
    event: ElevenLabsPeer["event"],
    lost: ElevenLabsPeer["lost"],
    log: ElevenLabsPeer["log"] = (type, fields) => console.log(JSON.stringify({ type, ...fields })),
  ) {
    this.connection = connection;
    this.pcm = pcm;
    this.event = event;
    this.lost = lost;
    this.log = log;
    void this.connected.promise.catch(() => {});
    this.openSocket(true);
  }

  private openSocket(includeOverride: boolean) {
    const { signedUrl, voiceId, language } = this.connection;
    let socket: WebSocket;
    try { socket = new WebSocket(signedUrl); }
    catch { throw new Error("Invalid ElevenLabs signed URL"); }
    this.socket = socket;
    const override = {
      ...(voiceId ? { tts: { voice_id: voiceId } } : {}),
      ...(language ? { agent: { language } } : {}),
    };
    this.withOverride = includeOverride && Object.keys(override).length > 0;

    // Never log signedUrl or query credentials; sanitize provider close/error diagnostics.
    socket.addEventListener("open", () => {
      if (this.closed || this.socket !== socket) return;
      this.send(this.withOverride
        ? { type: "conversation_initiation_client_data", conversation_config_override: override }
        : { type: "conversation_initiation_client_data" });
    });
    socket.addEventListener("message", ({ data }) => {
      if (this.closed || this.socket !== socket) return;
      try { this.receive(JSON.parse(decodeWsMessage(data))); }
      catch (error) {
        const detail = sanitizeDiagnostic(error);
        this.log("voice_elevenlabs_message_error", { ready: this.ready, error: detail });
        this.fail("error", `ElevenLabs message error (${detail})`);
      }
    });
    socket.addEventListener("error", event => {
      if (this.closed || this.socket !== socket) return;
      const errObj = (event as { error?: unknown; message?: unknown } | null)?.error ?? (event as { message?: unknown } | null)?.message;
      const detail = errObj ? sanitizeDiagnostic(errObj) : "WebSocket error";
      this.log("voice_elevenlabs_error", { ready: this.ready, withOverride: this.withOverride, error: detail });
      this.fail("error", `ElevenLabs WebSocket error: ${detail}`);
    });
    socket.addEventListener("close", ({ code, reason }) => {
      if (this.closed || this.socket !== socket) return;
      const cleanReason = sanitizeDiagnostic(reason, 200);
      this.log("voice_elevenlabs_close", { code, reason: cleanReason || null, ready: this.ready, withOverride: this.withOverride });
      // If the agent config disallows client-side overrides, retry once on the same signed URL without overrides.
      if (!this.ready && this.withOverride && !this.overrideRetried
        && (code === 1008 || code === 3000 || /override|not allowed|invalid.*config/i.test(cleanReason))) {
        this.retryWithoutOverride(`close ${code}${cleanReason ? `: ${cleanReason}` : ""}`);
        return;
      }
      const isMax = code === 1000 && /max call duration/i.test(reason);
      this.fail(isMax ? "max_duration" : "error", `ElevenLabs closed (${code}${cleanReason ? `: ${cleanReason}` : ""})`);
    });
  }

  private retryWithoutOverride(why: string) {
    this.overrideRetried = true;
    this.log("voice_elevenlabs_override_fallback", { why });
    const previous = this.socket;
    try { this.openSocket(false); }
    catch (error) { this.fail("error", sanitizeDiagnostic(error)); return; }
    try { previous.close(); } catch {}
  }

  connect() { return this.connected.promise; }

  private fail(reason: "max_duration" | "error", diagnostic?: string) {
    if (this.closed) return;
    if (!this.ready) {
      this.connected.reject(new Error(diagnostic || "ElevenLabs closed before connecting"));
    }
    this.close();
    this.lost(reason);
  }

  private send(frame: Record<string, unknown>) {
    if (!this.closed && this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  sendAudio(pcm24k: Uint8Array) {
    if (!this.ready || this.closed) return;
    let payload: Buffer;
    if (this.inputRate === 24_000) {
      payload = Buffer.from(pcm24k.buffer, pcm24k.byteOffset, pcm24k.byteLength);
    } else if (this.inputRate === 48_000) {
      const input = new DataView(pcm24k.buffer, pcm24k.byteOffset, pcm24k.byteLength);
      const sampleCount = pcm24k.byteLength >> 1;
      payload = Buffer.alloc(sampleCount * 4);
      for (let i = 0; i < sampleCount; i++) {
        const value = input.getInt16(i * 2, true);
        payload.writeInt16LE(Math.round((this.prevInputSample + value) / 2), i * 4);
        payload.writeInt16LE(value, i * 4 + 2);
        this.prevInputSample = value;
      }
    } else {
      const input = new DataView(pcm24k.buffer, pcm24k.byteOffset, pcm24k.byteLength);
      const samples = new Int16Array(pcm24k.byteLength >> 1);
      for (let i = 0; i < samples.length; i++) samples[i] = input.getInt16(i * 2, true);
      const converted = this.resampler24To16.push(samples);
      payload = Buffer.alloc(converted.length * 2);
      for (let i = 0; i < converted.length; i++) payload.writeInt16LE(converted[i], i * 2);
    }
    this.lastAudio = Date.now();
    this.startedAt ??= this.lastAudio - pcm24k.byteLength / 48;
    this.endedAt = this.lastAudio;
    this.send({ user_audio_chunk: payload.toString("base64") });
  }

  note(text: string) { this.send({ type: "contextual_update", text }); }

  prompt(text: string) { this.send({ type: "user_message", text }); }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.silence);
    this.connected.reject(new Error("ElevenLabs closed before connecting"));
    try { this.socket.close(); } catch {}
  }

  private startResponse() {
    if (this.responding) return;
    this.responding = true;
    this.event({ type: "response.created" });
  }

  private receive(frame: {
    type: string;
    conversation_initiation_metadata_event?: { user_input_audio_format?: string; agent_output_audio_format?: string };
    client_error_event?: { code?: string | number; message?: string };
    error?: { code?: string | number; message?: string } | string;
    message?: string;
    ping_event?: { event_id?: number };
    user_transcription_event?: { user_transcript?: string };
    agent_response_event?: { agent_response?: string };
    agent_response_correction_event?: { corrected_agent_response?: string };
    audio_event?: { audio_base_64?: string };
  }) {
    if (frame.type === "ping") {
      this.send({ type: "pong", event_id: frame.ping_event?.event_id });
      return;
    }
    if (frame.type === "client_error") {
      const code = frame.client_error_event?.code ?? (typeof frame.error === "object" ? frame.error?.code : undefined);
      const rawMessage = frame.client_error_event?.message ?? (typeof frame.error === "object" ? frame.error?.message : frame.error) ?? frame.message;
      const cleanMessage = sanitizeDiagnostic(rawMessage ?? "client_error", 200);
      this.log("voice_elevenlabs_client_error", { code: code ?? null, message: cleanMessage, ready: this.ready, withOverride: this.withOverride });
      if (!this.ready && this.withOverride && !this.overrideRetried) {
        this.retryWithoutOverride(`client_error${code ? ` ${code}` : ""}: ${cleanMessage}`);
        return;
      }
      this.fail("error", `ElevenLabs client_error${code ? ` (${code})` : ""}: ${cleanMessage}`);
      return;
    }
    if (frame.type === "conversation_initiation_metadata" && !this.ready) {
      const metadata = frame.conversation_initiation_metadata_event;
      const inRate = parsePcmRate(metadata?.user_input_audio_format);
      const outRate = parsePcmRate(metadata?.agent_output_audio_format);
      if ((inRate !== 16_000 && inRate !== 24_000 && inRate !== 48_000) || outRate === null) {
        const msg = `ElevenLabs unsupported audio format: in=${metadata?.user_input_audio_format ?? "none"} out=${metadata?.agent_output_audio_format ?? "none"}`;
        this.log("voice_elevenlabs_init_error", {
          userInputAudioFormat: metadata?.user_input_audio_format ?? null,
          agentOutputAudioFormat: metadata?.agent_output_audio_format ?? null,
        });
        this.fail("error", msg);
        return;
      }
      this.inputRate = inRate;
      this.outputResampler = outRate === AUDIO_RATE ? undefined : new Resampler(outRate);
      this.ready = true;
      this.connected.resolve();
      // Discord stops sending packets when nobody talks. ElevenLabs needs silence to advance its turn detection.
      const silenceBytes = Math.round((inRate * 20) / 1000) * 2;
      const silence = Buffer.alloc(silenceBytes).toString("base64");
      this.silence = setInterval(() => {
        if (Date.now() - this.lastAudio >= 20) this.send({ user_audio_chunk: silence });
      }, 20);
    }
    if (!this.ready) return;
    switch (frame.type) {
      case "audio": {
        const bytes = frame.audio_event?.audio_base_64;
        if (typeof bytes !== "string" || this.interrupted) break;
        this.startResponse();
        const raw = Buffer.from(bytes, "base64");
        if (!this.outputResampler) {
          this.pcm(raw);
        } else {
          const sampleCount = raw.byteLength >> 1;
          const floats = new Float32Array(sampleCount);
          for (let i = 0; i < sampleCount; i++) floats[i] = raw.readInt16LE(i * 2) / 32_768;
          const resampled = this.outputResampler.push(floats);
          const out = Buffer.alloc(resampled.length * 2);
          for (let i = 0; i < resampled.length; i++) {
            out.writeInt16LE(Math.max(-32_768, Math.min(32_767, Math.round(resampled[i] * 32_767))), i * 2);
          }
          if (out.length) this.pcm(out);
        }
        break;
      }
      case "interruption":
        this.interrupted = true;
        this.responding = false;
        this.event({ type: "interruption" });
        break;
      case "user_transcript": {
        const transcript = frame.user_transcription_event?.user_transcript;
        if (typeof transcript === "string" && transcript.trim()) {
          this.event({ type: "user_transcript", transcript, startedAt: this.startedAt, endedAt: this.endedAt });
        }
        this.startedAt = this.endedAt = undefined;
        this.interrupted = false;
        break;
      }
      case "agent_response":
      case "agent_response_correction": {
        const transcript = frame.type === "agent_response"
          ? frame.agent_response_event?.agent_response : frame.agent_response_correction_event?.corrected_agent_response;
        if (typeof transcript !== "string" || (this.interrupted && frame.type === "agent_response")) break;
        const form = WRITTEN_TOOL.exec(transcript)?.[0];
        if (form) this.event({ type: "tool_text_written" });
        if (frame.type === "agent_response") this.startResponse();
        this.event({ type: "response.output_audio_transcript.done", transcript });
        break;
      }
      case "agent_response_complete":
        this.responding = false;
        this.event({ type: "response.done" });
        this.event({ type: "audio.complete" });
        break;
    }
  }
}
