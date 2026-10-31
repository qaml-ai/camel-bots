import { describe, expect, it } from "vitest";
import { encodeWav, withSpoken } from "./dictation";

describe("dictation", () => {
  it("makes a WAV that says its length, and clips loud samples", () => {
    const file = encodeWav(new Float32Array([0, 0.5, -2, 2]), 16_000);
    const view = new DataView(file);
    expect(file.byteLength).toBe(44 + 8);
    expect(String.fromCharCode(...new Uint8Array(file, 0, 4))).toBe("RIFF");
    expect(String.fromCharCode(...new Uint8Array(file, 8, 4))).toBe("WAVE");
    expect(view.getUint32(24, true)).toBe(16_000);
    expect(view.getUint32(40, true)).toBe(8);
    expect(view.getInt16(46, true)).toBe(16_383);
    expect(view.getInt16(48, true)).toBe(-32_767);
    expect(view.getInt16(50, true)).toBe(32_767);
  });

  it("puts the words at the cursor, a word apart, and never replaces what's there", () => {
    expect(withSpoken("", 0, "Hello there", 100)).toEqual({ text: "Hello there", caret: 11, cut: false });
    expect(withSpoken("A bot", 5, "that rolls dice", 100)).toEqual({ text: "A bot that rolls dice", caret: 21, cut: false });
    expect(withSpoken("A bot\n", 6, "that rolls dice", 100)).toEqual({ text: "A bot\nthat rolls dice", caret: 21, cut: false });
    expect(withSpoken("A bot rolls", 6, "that", 100)).toEqual({ text: "A bot that rolls", caret: 10, cut: false });
    expect(withSpoken("A bot.", 5, "that rolls", 100)).toEqual({ text: "A bot that rolls.", caret: 16, cut: false });
  });

  it("keeps within the box's limit, and says when some didn't fit", () => {
    expect(withSpoken("12345", 5, "abcdef", 10)).toEqual({ text: "12345 abcd", caret: 10, cut: true });
    expect(withSpoken("1234567890", 10, "abc", 10)).toEqual({ text: "1234567890", caret: 10, cut: true });
    expect(withSpoken("12345", 5, "", 10)).toEqual({ text: "12345", caret: 5, cut: false });
  });
});
