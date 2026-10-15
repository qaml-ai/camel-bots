/**
 * The speaker: a second bot that joins the same voice channel and plays an Ogg Opus file of known speech (as is: no
 * encoder), so the listener can be checked without a person talking.
 *
 *   SPEAKER_TOKEN=… GUILD=… CHANNEL=… node --experimental-strip-types speak.ts [fixtures/three-phrases.ogg] [times]
 */

import { createReadStream } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { AudioPlayerStatus, NoSubscriberBehavior, StreamType, VoiceConnectionStatus, createAudioPlayer, createAudioResource, entersState, joinVoiceChannel } from "@discordjs/voice";
import { MiniGateway, safeDebug } from "./gateway.ts";

export const FIXTURE = fileURLToPath(new URL("./fixtures/three-phrases.ogg", import.meta.url));
/** What fixtures/three-phrases.ogg says (macOS `say`, Samantha), 2.5 s of silence between: three utterances. */
export const FIXTURE_PHRASES = [
  "The quick brown fox jumps over the lazy dog.",
  "Camel bots can listen in a voice channel and write down what people say.",
  "Please order two large pizzas with mushrooms for the team meeting on Friday.",
];

export async function speaker(options: { token: string; guild: string; channel: string; log?: (line: string) => void }) {
  const log = options.log ?? ((line: string) => console.error(`[speak ${new Date().toISOString()}] ${line}`));
  const gateway = new MiniGateway(options.token, log);
  await gateway.connect();
  await gateway.guild(options.guild);
  const connection = joinVoiceChannel({ guildId: options.guild, channelId: options.channel, adapterCreator: gateway.adapter(options.guild), selfDeaf: true, selfMute: false, debug: true, group: "speaker" });
  connection.on("debug", (line) => {
    const safe = safeDebug(line);
    if (safe && /dave|transition|epoch/i.test(safe)) log(`voice debug: ${safe}`);
  });
  connection.on("stateChange", (from, to) => log(`voice connection ${from.status} -> ${to.status}`));
  await entersState(connection, VoiceConnectionStatus.Ready, 30_000);
  const player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play } });
  player.on("error", (error) => log(`player error: ${error.message}`));
  connection.subscribe(player);
  return {
    gateway, connection,
    /** Plays the file to its end; resolves with when it started and ended. */
    async play(file = FIXTURE) {
      player.play(createAudioResource(createReadStream(file), { inputType: StreamType.OggOpus }));
      await entersState(player, AudioPlayerStatus.Playing, 10_000);
      const startedAt = Date.now();
      log(`playing ${file}`);
      await entersState(player, AudioPlayerStatus.Idle, 5 * 60_000);
      return { startedAt, endedAt: Date.now() };
    },
    leave() {
      player.stop();
      if (connection.state.status !== VoiceConnectionStatus.Destroyed) connection.destroy();
      gateway.close();
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const need = (name: string) => process.env[name] ?? (console.error(`${name} is not set`), process.exit(2));
  const session = await speaker({ token: need("SPEAKER_TOKEN"), guild: need("GUILD"), channel: need("CHANNEL") });
  const times = Number(process.argv[3] ?? 1);
  for (let i = 0; i < times; i++) console.log(JSON.stringify({ type: "played", ...(await session.play(process.argv[2] ?? FIXTURE)) }));
  session.leave();
  process.exit(0);
}
