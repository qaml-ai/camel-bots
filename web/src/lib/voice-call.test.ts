import { describe, expect, it } from "vitest";
import { FRAME, Framer, resample, speechSamples } from "./voice-call";

describe("live voice call audio", () => {
  it("frames the microphone in 20 ms PCM messages, keeping the rest for the next", () => {
    const framer = new Framer();
    expect(framer.push(new Float32Array(FRAME - 10).fill(0.5))).toHaveLength(0);
    const frames = framer.push(new Float32Array(FRAME + 20).fill(0.5));
    expect(frames).toHaveLength(2);
    expect(frames[0]!.length).toBe(1 + FRAME * 2);
    expect(frames[0]![0]).toBe(2);
    expect(new DataView(frames[0]!.buffer).getInt16(1, true)).toBe(16_384);
    // Loud input is clipped, not wrapped.
    const [loud] = new Framer().push(new Float32Array(FRAME).fill(2));
    expect(new DataView(loud!.buffer).getInt16(1, true)).toBe(32_767);
  });

  it("reads the bot's speech off PCM messages; other messages are not speech", () => {
    const message = new Uint8Array(1 + 4);
    message[0] = 2;
    new DataView(message.buffer).setInt16(1, 16_384, true);
    new DataView(message.buffer).setInt16(3, -32_768, true);
    expect(Array.from(speechSamples(message.buffer)!)).toEqual([0.5, -1]);
    expect(speechSamples(Uint8Array.from([1, 0, 0]).buffer)).toBeNull();
  });

  it("resamples when the browser's rate isn't 48 kHz", () => {
    const input = Float32Array.from([0, 1, 0, -1]);
    expect(resample(input, 48_000, 48_000)).toBe(input);
    expect(resample(input, 48_000, 24_000)).toHaveLength(2);
    expect(Array.from(resample(Float32Array.from([0, 1]), 24_000, 48_000))).toEqual([0, 0.5, 1, 1]);
  });
});
