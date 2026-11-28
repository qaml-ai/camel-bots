import { deferred } from "./deferred.ts";
import { randomInt } from "node:crypto";
import { MediaStreamTrack, RTCPeerConnection, RtpHeader, RtpPacket, useOPUS } from "werift";
import { Resampler } from "./media/audio-decode.ts";
import { Opus } from "./media/opus.ts";
import { JitterBuffer } from "./media/jitter.ts";

import type { Peer, PeerEvent } from "./peer.ts";

/** If OpenAI/CamelRun closes the events channel after this much silence, treat it as an idle end rather than an error. */
const IDLE_CLOSE_MS = 4 * 60_000;

export class OpenAIPeer implements Peer {
  private readonly connection = new RTCPeerConnection({ codecs: { audio: [useOPUS()] }, bundlePolicy: "max-bundle", iceServers: [] });
  private readonly track = new MediaStreamTrack({ kind: "audio" });
  private readonly channel = this.connection.createDataChannel("oai-events");
  private readonly encoder = new Opus(48_000, 1, "voip");
  private readonly decoder = new Opus(48_000, 2, "voip");
  private readonly downsample = new Resampler(48_000);
  private readonly connected = deferred<void>();
  private readonly ssrc = randomInt(2 ** 32);
  private sequence = randomInt(2 ** 16);
  private timestamp = randomInt(2 ** 32);
  private previous = 0;
  private pending: Buffer = Buffer.alloc(0);
  private timer?: ReturnType<typeof setInterval>;
  private readonly jitter: JitterBuffer<Buffer>;
  private closed = false;
  private open = false;
  private outputAudioPlaying = false;
  private lastActivityAt = Date.now();

  constructor(pcm: (frame: Uint8Array) => void, event: (event: PeerEvent) => void, failed: (reason: string) => void) {
    void this.connected.promise.catch(() => {});
    this.connection.addTransceiver(this.track, { direction: "sendrecv" });
    this.jitter = new JitterBuffer((_ssrc, packet) => {
      try {
        const stereo = this.decoder.decode(packet);
        const mono = new Float32Array(stereo.length / 4);
        for (let i = 0; i < mono.length; i++) mono[i] = (stereo.readInt16LE(i * 4) + stereo.readInt16LE(i * 4 + 2)) / 2;
        const down = this.downsample.push(mono);
        const bytes = Buffer.alloc(down.length * 2);
        for (let i = 0; i < down.length; i++) bytes.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(down[i]))), i * 2);
        if (this.outputAudioPlaying) pcm(bytes);
      } catch { failed("OpenAI Opus decoding failed"); }
    });
    this.connection.onTrack.subscribe(track => track.onReceiveRtp.subscribe(packet => {
      if (packet.payload.length) this.jitter.push(packet.header.ssrc, packet.header.sequenceNumber, packet.payload);
    }));
    this.connection.connectionStateChange.subscribe(state => {
      if (this.closed) return;
      if (state === "closed" && this.open && Date.now() - this.lastActivityAt >= IDLE_CLOSE_MS) failed("idle");
      else if (state === "failed" || state === "closed") failed(`OpenAI WebRTC ${state}`);
    });
    this.channel.stateChange.subscribe(state => {
      if (state === "open") {
        this.open = true;
        this.lastActivityAt = Date.now();
        this.connected.resolve();
        this.timer = setInterval(() => {
          try { this.sendFrame(); }
          catch { failed("OpenAI Opus encoding or RTP sending failed"); }
        }, 20);
      }
      if (state === "closed" && !this.closed) {
        if (this.open && Date.now() - this.lastActivityAt >= IDLE_CLOSE_MS) failed("idle");
        else failed("OpenAI events channel closed");
      }
    });
    this.channel.onMessage.subscribe(message => {
      let decoded: PeerEvent;
      try { decoded = JSON.parse(String(message)); }
      catch { failed("OpenAI sent a malformed event"); return; }
      if (typeof decoded?.type !== "string") return;
      if (decoded.type === "input_audio_buffer.speech_started"
        || decoded.type === "input_audio_buffer.speech_stopped"
        || decoded.type === "conversation.item.input_audio_transcription.completed"
        || decoded.type === "response.created"
        || decoded.type === "response.done"
        || decoded.type === "output_audio_buffer.started") {
        this.lastActivityAt = Date.now();
      }
      // The WebRTC track keeps sending idle audio between spoken responses.
      // Stream only while OpenAI is playing out its output buffer, which can outlast response.done.
      if (decoded.type === "output_audio_buffer.started") this.outputAudioPlaying = true;
      if (decoded.type === "output_audio_buffer.stopped" || decoded.type === "output_audio_buffer.cleared")
        this.outputAudioPlaying = false;
      event(decoded);
    });
  }

  async offer(): Promise<string> {
    await this.connection.setLocalDescription(await this.connection.createOffer());
    return this.connection.localDescription!.sdp;
  }

  async answer(sdp: string): Promise<void> {
    await this.connection.setRemoteDescription({ type: "answer", sdp });
    await this.connected.promise;
  }

  sendAudio(pcm: Uint8Array) {
    if (this.open && !this.closed) this.pending = Buffer.concat([this.pending, pcm]);
  }

  private sendFrame() {
    const source = this.pending.length >= 960 ? this.pending.subarray(0, 960) : Buffer.alloc(960);
    if (this.pending.length >= 960) this.pending = this.pending.subarray(960);
    const up = Buffer.alloc(1920);
    for (let i = 0; i < 480; i++) {
      const value = source.readInt16LE(i * 2);
      up.writeInt16LE(Math.round((this.previous + value) / 2), i * 4);
      up.writeInt16LE(value, i * 4 + 2);
      this.previous = value;
    }
    const payload = this.encoder.encode(up, 960);
    const header = new RtpHeader({ payloadType: 96, sequenceNumber: this.sequence, timestamp: this.timestamp, ssrc: this.ssrc });
    this.sequence = (this.sequence + 1) & 0xffff;
    this.timestamp = (this.timestamp + 960) >>> 0;
    this.track.writeRtp(new RtpPacket(header, payload));
  }

  private send(event: Record<string, unknown>) {
    if (!this.open || this.closed) throw new Error("OpenAI events channel is not open");
    this.channel.send(JSON.stringify(event));
  }

  note(text: string) {
    this.lastActivityAt = Date.now();
    this.send({ type: "conversation.item.create", item: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
  }

  prompt(instructions: string) {
    this.lastActivityAt = Date.now();
    this.note(instructions);
    this.send({ type: "response.create", response: { instructions } });
  }

  cancel() { this.send({ type: "response.cancel" }); }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.connected.reject(new Error("OpenAI WebRTC closed before connecting"));
    clearInterval(this.timer);
    this.jitter.close();
    this.encoder.delete();
    this.decoder.delete();
    this.track.stop();
    await this.connection.close();
  }
}
