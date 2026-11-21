import { deferred } from "./deferred.ts";
import { Resampler24To16 } from "./media/resample.ts";
import type { Peer, PeerEvent } from "./peer.ts";

export type ElevenLabsConnection = { signedUrl: string; voiceId?: string; language?: string };

// Lifted from qaml-ai/run aa274ab8 src/voice/realtime/elevenlabs.ts (2026-11-14); only imports changed.
const WRITTEN_TOOL = /\b(?:tool_code|default_api|tool_call|ask_agent|stay_silent|contextual_update|system__message_to_speak)\b|:call:|<\/?(?:tool|function|invoke)/i;

export class ElevenLabsPeer implements Peer {
  private readonly socket: WebSocket;
  private readonly connected = deferred<void>();
  private readonly resampler = new Resampler24To16();
  private ready = false;
  private closed = false;
  private responding = false;
  private interrupted = false;
  private silence?: ReturnType<typeof setInterval>;
  private lastAudio = 0;
  private startedAt?: number;
  private endedAt?: number;

  private readonly pcm: (frame: Uint8Array) => void;
  private readonly event: (event: PeerEvent) => void;
  private readonly lost: (reason: "max_duration" | "error") => void;

  constructor({ signedUrl, voiceId, language }: ElevenLabsConnection, pcm: ElevenLabsPeer["pcm"],
    event: ElevenLabsPeer["event"], lost: ElevenLabsPeer["lost"]) {
    this.pcm = pcm;
    this.event = event;
    this.lost = lost;
    try { this.socket = new WebSocket(signedUrl); }
    catch { throw new Error("Invalid ElevenLabs signed URL"); }

    // The URL, provider errors and close text can contain credentials. Use fixed diagnostics.
    this.socket.addEventListener("open", () => {
      if (this.closed) return;
      this.send({ type: "conversation_initiation_client_data", conversation_config_override: {
        ...(voiceId ? { tts: { voice_id: voiceId } } : {}), ...(language ? { agent: { language } } : {}),
      } });
    });
    this.socket.addEventListener("message", ({ data }) => {
      if (this.closed) return;
      try { this.receive(JSON.parse(String(data))); }
      catch { this.fail("error"); }
    });
    this.socket.addEventListener("error", () => this.fail("error"));
    this.socket.addEventListener("close", ({ code, reason }) => {
      this.fail(code === 1000 && /max call duration/i.test(reason) ? "max_duration" : "error");
    });
  }

  connect() { return this.connected.promise; }

  private fail(reason: "max_duration" | "error") {
    if (this.closed) return;
    this.close();
    this.lost(reason);
  }

  private send(frame: Record<string, unknown>) {
    if (!this.closed && this.socket.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(frame));
  }

  sendAudio(pcm24k: Uint8Array) {
    if (!this.ready || this.closed) return;
    const input = new DataView(pcm24k.buffer, pcm24k.byteOffset, pcm24k.byteLength);
    const samples = new Int16Array(pcm24k.byteLength >> 1);
    for (let i = 0; i < samples.length; i++) samples[i] = input.getInt16(i * 2, true);
    const converted = this.resampler.push(samples);
    const bytes = Buffer.alloc(converted.length * 2);
    for (let i = 0; i < converted.length; i++) bytes.writeInt16LE(converted[i], i * 2);
    this.lastAudio = Date.now();
    this.startedAt ??= this.lastAudio - pcm24k.byteLength / 48;
    this.endedAt = this.lastAudio;
    this.send({ user_audio_chunk: bytes.toString("base64") });
  }

  note(text: string) { this.send({ type: "contextual_update", text }); }

  prompt(text: string) { this.send({ type: "user_message", text }); }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.silence);
    this.connected.reject(new Error("ElevenLabs closed before connecting"));
    this.socket.close();
  }

  private startResponse() {
    if (this.responding) return;
    this.responding = true;
    this.event({ type: "response.created" });
  }

  private receive(frame: {
    type: string;
    conversation_initiation_metadata_event?: { user_input_audio_format?: string; agent_output_audio_format?: string };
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
    if (frame.type === "client_error") { this.fail("error"); return; }
    if (frame.type === "conversation_initiation_metadata" && !this.ready) {
      const metadata = frame.conversation_initiation_metadata_event;
      if (metadata?.user_input_audio_format !== "pcm_16000" || metadata.agent_output_audio_format !== "pcm_24000") {
        this.fail("error");
        return;
      }
      this.ready = true;
      this.connected.resolve();
      // Discord stops sending packets when nobody talks. ElevenLabs needs silence to advance its turn detection.
      const silence = Buffer.alloc(640).toString("base64");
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
        this.pcm(Buffer.from(bytes, "base64"));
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
