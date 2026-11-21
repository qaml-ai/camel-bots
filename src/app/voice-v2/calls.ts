import { randomUUID } from "node:crypto";
import { HostError } from "../../discord/index.ts";
import type { BotHost, VoiceRecording } from "../../types.ts";
import { savedVoice, type Link, type VoiceAudio, type VoiceCalls } from "../voice.ts";
import { callVoice } from "../../shared/voices.ts";
import { EVENT_FILES } from "../../runtime/index.ts";
import { botCreditNow, creditError, noteCreditRefusal } from "../credits.ts";
import { limitHit } from "../../ops/limit-hits.ts";
import { joinOptions } from "../voice-options.ts";
import { decodeAudio } from "./media/audio-decode.ts";
import { recordingPrefix, type Join, type VoiceService } from "./service.ts";

export class VoiceHost {
  private readonly service: VoiceService;

  constructor(service: VoiceService) { this.service = service; }

  bindJoin(join: VoiceCalls["join"]) { this.service.joinCall = join; }

  join(bot: string, channel: string, options: Parameters<VoiceCalls["join"]>[2]) {
    if (!this.service.joinCall) throw new HostError("The voice gateway is not attached");
    return this.service.joinCall(bot, channel, options);
  }
  joinGateway(link: Link, request: Join, notice: string) { return this.service.joinGateway(link, request, notice); }
  channelOf(bot: string, guild: string, user: string) { return this.service.channelOf(bot, guild, user); }
  list(bot: string) { return this.service.list(bot); }

  async leave(bot: string, guild: string | null, { hold = true } = {}): Promise<{ left: boolean }> {
    const call = await this.service.find(bot, guild, true);
    if (!call) return { left: false };
    if (hold) await this.service.hold(call);
    return this.service.command(call, { op: "leave", reason: "requested" });
  }

  async gatewayReset(bot: string, guild: string) {
    const call = await this.service.find(bot, guild);
    if (call) await this.service.command(call, { op: "leave", reason: "credentials" });
  }

  private async live(bot: string, guild: string | null, speak = false) {
    const call = await this.service.find(bot, guild);
    if (!call) throw new HostError("The bot isn't in a voice channel there: ctx.voice.join first");
    if (speak && !call.speak) throw new HostError("The bot joined that call to listen only: speaking needs `speak: true` in the manifest");
    return call;
  }

  async stop(bot: string, guild: string | null): Promise<{ stopped: boolean }> {
    const call = await this.live(bot, guild);
    return call.speak ? this.service.command(call, { op: "stop" }) : { stopped: false };
  }

  async say(bot: string, guild: string | null, text: string, options: { interrupt?: boolean } = {}): Promise<{ queued: number }> {
    const call = await this.live(bot, guild, true);
    const { credit: { subject, bucket }, since } = await botCreditNow(this.service.db, bot);
    if (this.service.deps.credits?.isLocal) {
      const refusal = await this.service.deps.credits.refusal(subject, bucket);
      if (refusal) {
        await noteCreditRefusal(this.service.db, bot, since, creditError(refusal));
        limitHit("ai_budget", bot, null);
        throw new HostError("This bot's owner has used today's AI budget for their bots. It comes back at midnight UTC.", "day");
      }
    }
    const { audio } = await this.service.deps.camelRun.speech({ text, voice: typeof call.options.voice === "object" ? callVoice(await savedVoice(this.service.db, bot)) : call.options.voice, subject, bucket, context: { bot } });
    if (this.service.deps.credits?.isLocal) {
      const estimatedUsd = Math.max(0.0001, text.length * 0.000015);
      await this.service.deps.credits.debit(subject, bucket, estimatedUsd, `speech:${randomUUID()}`, { call: "speech", bot }).catch(() => undefined);
    }
    const frames: Uint8Array[] = [];
    for await (const chunk of decodeAudio(audio)) frames.push(chunk);
    return this.service.command(call, { op: "say", pcm: Uint8Array.from(Buffer.concat(frames)), text, ...options });
  }

  async prompt(bot: string, guild: string | null, instructions: string, options: { interrupt?: boolean } = {}): Promise<{ queued: number }> {
    return this.service.command(await this.live(bot, guild, true), { op: "prompt", instructions, ...options });
  }

  async play(bot: string, guild: string | null, source: { url: string } | { bytes: Uint8Array }, options: { title?: string; next?: boolean; volume?: number } = {}): Promise<{ track: string; position: number }> {
    if ("url" in source && !URL.canParse(source.url)) throw new HostError("Voice audio needs a valid HTTPS URL");
    if ("url" in source && new URL(source.url).protocol !== "https:") throw new HostError("Voice audio needs an HTTPS URL");
    return this.service.command(await this.live(bot, guild, true), { op: "play", source, options });
  }

  async audio(bot: string, guild: string | null, control?: { action?: "pause" | "resume" | "skip" | "stop"; volume?: number }): Promise<VoiceAudio> {
    const state = await this.service.command<VoiceAudio>(await this.live(bot, guild, true), { op: "audio", ...control });
    const track = (entry: VoiceAudio["queue"][number]) => ({ id: entry.id, title: entry.title });
    return { playing: state.playing && { ...track(state.playing), positionMs: state.playing.positionMs }, queue: state.queue.map(track), volume: state.volume, paused: state.paused };
  }

  async recordStart(bot: string, guild: string | null, given: unknown): ReturnType<VoiceCalls["recordStart"]> {
    return this.service.command(await this.live(bot, guild), { op: "startRecording", given });
  }

  async recordStop(bot: string, guild: string | null): Promise<VoiceRecording> {
    return this.service.command(await this.live(bot, guild), { op: "recordStop" });
  }

  private async recordingRow(bot: string, id: string) {
    const { rows: [row] } = await this.service.db.query("select state, expires_at from voice_recordings where id = $1 and bot = $2", [id, bot]);
    return row;
  }

  async recording(bot: string, id: string): Promise<VoiceRecording> {
    const row = await this.recordingRow(bot, id);
    if (row?.state === "recording") throw new HostError("That recording is still going: ctx.voice.record.stop() first");
    if (row?.state !== "ready" || new Date(row.expires_at).getTime() <= Date.now()) throw new HostError("That recording's files are gone");
    const manifest = await this.service.deps.objects.get(recordingPrefix(id) + "manifest.json");
    if (!manifest) throw new HostError("That recording's files are gone");
    return JSON.parse(Buffer.from(manifest).toString("utf8"));
  }

  async deleteRecording(bot: string, id: string): Promise<{ deleted: boolean }> {
    const row = await this.recordingRow(bot, id);
    if (!row) return { deleted: false };
    if (row.state === "recording") throw new HostError("That recording is still going: ctx.voice.record.stop() first");
    const objects = this.service.deps.objects;
    for await (const { key } of objects.list(recordingPrefix(id))) await objects.delete(key);
    await this.service.db.query("delete from voice_recordings where id = $1 and bot = $2", [id, bot]);
    return { deleted: true };
  }

  async recordingFile(bot: string, id: string, name: string, maxBytes: number): Promise<Uint8Array> {
    const view = await this.recording(bot, id);
    const file = view.files.find(file => file.name === name);
    if (!file) throw new HostError("That recording file does not exist");
    if (file.size > maxBytes) throw new HostError("That recording file is too big for this event");
    const bytes = await this.service.deps.objects.get(recordingPrefix(id) + name);
    if (!bytes) throw new HostError("That recording file is gone");
    return bytes;
  }

  voiceHost(_app: string, bot: string, _link: Link): BotHost["voice"] {
    return {
      join: (channel, options) => {
        if (!channel) throw new HostError("Choose a voice channel to join");
        return this.join(bot, channel, { options: joinOptions(options) });
      },
      channelOf: (user, guild) => {
        if (!guild) throw new HostError("Pass the server's id");
        return this.channelOf(bot, guild, user);
      },
      list: () => this.list(bot),
      leave: guild => this.leave(bot, guild),
      stop: guild => this.stop(bot, guild),
      say: (text, { guild, ...options }) => this.say(bot, guild, text, options),
      prompt: (instructions, { guild, ...options }) => this.prompt(bot, guild, instructions, options),
      play: (source, { guild, ...options }) => this.play(bot, guild, source, options),
      audio: ({ guild, ...control }) => this.audio(bot, guild, control),
      record: {
        start: (guild, options) => this.recordStart(bot, guild, options),
        stop: guild => this.recordStop(bot, guild),
        get: id => this.recording(bot, id),
        delete: id => this.deleteRecording(bot, id),
        file: (id, name) => this.recordingFile(bot, id, name, EVENT_FILES.bytes),
      },
    };
  }
}
