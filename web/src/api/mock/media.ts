import type { OutgoingMessage, PreviewAction } from "../types";
import clipUrl from "./media-clip.webm?url";

/**
 * `?mockMedia`: a bot answers a message that mentions it with a voice message, a song and a video (an attached file, and
 * one in a gallery), so the test channel's own players show (bot/preview/media-player.tsx). `?mockMedia=fail`: the same
 * messages with files that can't be played. The sounds are made here; the video is a 6-second clip beside this file.
 */
export const MOCK_MEDIA = new URLSearchParams(window.location.search).get("mockMedia");

type File = NonNullable<OutgoingMessage["files"]>[number];

/** `seconds` of mono 16-bit sound at 22.05 kHz, as a WAV; `sample` gives each one, -1 to 1, from its time. */
function wav(seconds: number, sample: (time: number) => number): Blob {
  const rate = 22_050;
  const count = Math.round(rate * seconds);
  const view = new DataView(new ArrayBuffer(44 + count * 2));
  const text = (at: number, value: string) => [...value].forEach((char, index) => view.setUint8(at + index, char.charCodeAt(0)));
  text(0, "RIFF"); view.setUint32(4, 36 + count * 2, true); text(8, "WAVE"); text(12, "fmt ");
  view.setUint32(16, 16, true); view.setUint16(20, 1, true); view.setUint16(22, 1, true); view.setUint32(24, rate, true);
  view.setUint32(28, rate * 2, true); view.setUint16(32, 2, true); view.setUint16(34, 16, true); text(36, "data"); view.setUint32(40, count * 2, true);
  for (let index = 0; index < count; index++) {
    const time = index / rate;
    const fade = Math.min(1, time / 0.02, (seconds - time) / 0.05);
    view.setInt16(44 + index * 2, Math.round(Math.max(-1, Math.min(1, sample(time))) * fade * 30_000), true);
  }
  return new Blob([view.buffer], { type: "audio/wav" });
}

/** A hum that rises and falls like someone talking: syllables about four a second, a breath now and then. */
function talking(): (time: number) => number {
  let phase = 0;
  let last = 0;
  return (time) => {
    const pitch = 150 + 30 * Math.sin(time * 1.7) + 12 * Math.sin(time * 5.3);
    phase += 2 * Math.PI * pitch * (time - last);
    last = time;
    const syllable = Math.sin(Math.PI * ((time * 4.2) % 1)) ** 2;
    const breath = time % 2.7 < 2.2 ? 1 : 0;
    return 0.45 * syllable * breath * (Math.sin(phase) + 0.5 * Math.sin(2 * phase) + 0.25 * Math.sin(3 * phase));
  };
}

/** A little tune: a pentatonic line over a slow bass, each note fading. */
function tune(time: number): number {
  const notes = [0, 2, 4, 7, 9, 7, 4, 2, 0, 4, 7, 12, 9, 7, 4, 2];
  const beat = 0.375;
  const step = Math.floor(time / beat);
  const since = time - step * beat;
  const note = 330 * 2 ** (notes[step % notes.length] / 12);
  const bass = 110 * 2 ** ([0, 5, 7, 5][Math.floor(time / (beat * 8)) % 4] / 12);
  const lead = Math.sin(2 * Math.PI * note * time) * Math.exp(-since * 5);
  const low = Math.sin(2 * Math.PI * bass * time) * (0.6 + 0.4 * Math.exp(-(time % (beat * 8)) * 1.5));
  return 0.32 * lead + 0.22 * low;
}

/** Bytes no player can read, as a file of `type`. */
const broken = (type: string) => new Blob([new Uint8Array(4096).fill(7)], { type });

let made: Promise<{ voice: File; song: File; clip: File }> | undefined;

function files() {
  made ??= (async () => {
    const fail = MOCK_MEDIA === "fail";
    const voice = fail ? broken("audio/wav") : wav(6.4, talking());
    const song = fail ? broken("audio/wav") : wav(24, tune);
    const clip = fail ? broken("video/webm") : await (await fetch(clipUrl)).blob();
    return {
      voice: { name: "voice-message.wav", contentType: "audio/wav", size: voice.size, url: URL.createObjectURL(voice), voice: { seconds: 6.4 } },
      song: { name: "camel-theme.wav", contentType: "audio/wav", size: song.size, url: URL.createObjectURL(song) },
      // The clip at its address (not a copy), so a test can slow it down or fail it.
      clip: { name: "clip-of-the-week.webm", contentType: "video/webm", size: clip.size, url: fail ? URL.createObjectURL(clip) : clipUrl },
    };
  })();
  return made;
}

/** A square picture for the gallery, without the network: an emoji on a color. */
const poster = `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 80 80"><rect width="80" height="80" fill="#eb459e"/><text x="40" y="54" font-size="40" text-anchor="middle">🎬</text></svg>`)}`;

/** The bot's answer: a voice message alone (as Discord sends one), a song and a clip, then the clip in a gallery. */
export async function mockMediaReplies(): Promise<PreviewAction[]> {
  const { voice, song, clip } = await files();
  return [
    { type: "reply", message: { files: [voice] } },
    { type: "reply", message: { content: "Here's the theme song and this week's clip 🎬", files: [song, clip] } },
    {
      type: "reply",
      message: {
        layout: [{
          type: "container", accentColor: 0x5865f2, components: [
            { type: "text", content: "## Clip of the week\nVote for next week's in #clips." },
            { type: "gallery", items: [{ url: `attachment://${clip.name}`, description: "Clip of the week" }, { url: poster, description: "Poster" }] },
          ],
        }],
        files: [clip],
      },
    },
  ];
}
