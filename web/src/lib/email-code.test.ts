import { describe, expect, it } from "vitest";
import { addressProblem, codeDigits, countdown, enterDigits, pasteDigits, secondsLeft } from "./email-code";

const empty = ["", "", "", "", "", ""];

describe("the address", () => {
  it("takes an email address and says why it won't take anything else, in the server's words", () => {
    expect(addressProblem("pat@example.com")).toBeNull();
    expect(addressProblem("  pat.lee+help@mail.example.co.uk ")).toBeNull();
    for (const bad of ["", "pat", "pat@", "@example.com", "pat@example", "pat @example.com", "pat@example.", `${"a".repeat(250)}@example.com`]) {
      expect(addressProblem(bad)).toBe("Enter a valid email address");
    }
  });
});

describe("the code's six boxes", () => {
  it("fills all six from a paste, wherever it lands, however the code is written", () => {
    expect(pasteDigits(empty, 3, "123456")).toEqual({ boxes: ["1", "2", "3", "4", "5", "6"], focus: 5 });
    expect(pasteDigits(["9", "9", "", "", "", ""], 0, "Your camel bots code: 123 456")).toEqual({ boxes: ["1", "2", "3", "4", "5", "6"], focus: 5 });
    expect(codeDigits("12-34-56-78")).toBe("123456");
  });

  it("fills from the box when a paste is part of a code, and ignores one with no digits", () => {
    expect(pasteDigits(["4", "8", "", "", "", ""], 2, "12")).toEqual({ boxes: ["4", "8", "1", "2", "", ""], focus: 4 });
    expect(pasteDigits(["4", "", "", "", "", ""], 1, "hello")).toEqual({ boxes: ["4", "", "", "", "", ""], focus: 1 });
    // More than fits from there: the rest is dropped.
    expect(pasteDigits(empty, 4, "789").boxes).toEqual(["", "", "", "", "7", "8"]);
  });

  it("moves on as digits are typed, replaces a box's digit, and takes a phone's autofill whole", () => {
    expect(enterDigits(empty, 0, "4")).toEqual({ boxes: ["4", "", "", "", "", ""], focus: 1 });
    // Typed after the digit already there, or before it: the new one replaces it.
    expect(enterDigits(["4", "8", "", "", "", ""], 1, "87")).toEqual({ boxes: ["4", "7", "", "", "", ""], focus: 2 });
    expect(enterDigits(["4", "8", "", "", "", ""], 1, "78")).toEqual({ boxes: ["4", "7", "", "", "", ""], focus: 2 });
    expect(enterDigits(empty, 0, "123456")).toEqual({ boxes: ["1", "2", "3", "4", "5", "6"], focus: 5 });
    // Letters don't go in; a box emptied is cleared, and keeps the focus.
    expect(enterDigits(empty, 2, "x")).toEqual({ boxes: empty, focus: 2 });
    expect(enterDigits(["4", "8", "1", "", "", ""], 2, "")).toEqual({ boxes: ["4", "8", "", "", "", ""], focus: 2 });
    // The last box stays the last.
    expect(enterDigits(["1", "2", "3", "4", "5", ""], 5, "6")).toEqual({ boxes: ["1", "2", "3", "4", "5", "6"], focus: 5 });
  });
});

describe("the wait before another code", () => {
  it("counts down in m:ss, rounding up, never below zero", () => {
    const sent = 1_000_000;
    const resendAt = sent + 60_000;
    expect(countdown(secondsLeft(resendAt, sent))).toBe("1:00");
    expect(countdown(secondsLeft(resendAt, sent + 17_500))).toBe("0:43");
    expect(countdown(secondsLeft(resendAt, sent + 18_000))).toBe("0:42");
    expect(secondsLeft(resendAt, sent + 59_001)).toBe(1);
    expect(secondsLeft(resendAt, sent + 60_000)).toBe(0);
    expect(secondsLeft(resendAt, sent + 90_000)).toBe(0);
    expect(countdown(125)).toBe("2:05");
    expect(countdown(-3)).toBe("0:00");
  });
});
