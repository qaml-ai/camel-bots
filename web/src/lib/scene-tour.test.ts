import { describe, expect, it } from "vitest";
import { advance, chattingTimes, commandsTimes, END, FADE_MS, playScene, progress, sceneLengths, startTour, TICK_MS, typed, type Tour } from "./scene-tour";

const lens = [1000, 2000, 1500, 1200];
/** Ticks `ms` of time, as the preview's timer does. */
function run(tour: Tour, ms: number, hold = false): Tour {
  let current = tour;
  for (let elapsed = 0; elapsed < ms; elapsed += TICK_MS) current = advance(current, TICK_MS, lens, hold);
  return current;
}

describe("the preview's tour", () => {
  it("plays the four scenes once, in order, then rests on the first with its line full", () => {
    let tour = startTour(false);
    expect(tour).toEqual({ index: 0, t: 0, mode: "tour" });
    tour = run(tour, 500);
    expect(tour.index).toBe(0);
    expect(progress(tour, lens[0])).toBeCloseTo(0.5);
    // Each scene ends, holds through the crossfade, then the next starts.
    tour = run(tour, 500 + FADE_MS);
    expect(tour).toEqual({ index: 1, t: 0, mode: "tour" });
    tour = run(tour, 2000 + FADE_MS);
    expect(tour.index).toBe(2);
    tour = run(tour, 1500 + FADE_MS);
    expect(tour.index).toBe(3);
    tour = run(tour, 1200 + FADE_MS);
    expect(tour).toEqual({ index: 0, t: END, mode: "rest" });
    expect(progress(tour, lens[0])).toBe(1);
    // Resting, nothing moves.
    expect(run(tour, 60_000)).toBe(tour);
  });

  it("holds on the current scene while it's pointed at or focused, at its end with the line full", () => {
    let tour = run(startTour(false), 300);
    tour = run(tour, 10_000, true);
    expect(tour).toEqual({ index: 0, t: 1000, mode: "tour" });
    expect(progress(tour, lens[0])).toBe(1);
    // Held at its end, a tick changes nothing: the same object, so nothing is drawn again.
    expect(advance(tour, TICK_MS, lens, true)).toBe(tour);
    tour = run(tour, FADE_MS + TICK_MS);
    expect(tour.index).toBe(1);
  });

  it("plays a picked scene once and rests on it; with reduced motion, it shows its last frame at once", () => {
    let tour = playScene(2, false);
    expect(tour).toEqual({ index: 2, t: 0, mode: "one" });
    // Holding doesn't apply outside the tour.
    tour = run(tour, 1500, true);
    expect(tour).toEqual({ index: 2, t: END, mode: "rest" });
    expect(startTour(true)).toEqual({ index: 0, t: END, mode: "rest" });
    expect(playScene(3, true)).toEqual({ index: 3, t: END, mode: "rest" });
  });
});

describe("the scenes' timing", () => {
  const text = { name: "brainy", appName: "Brainy", command: "trivia" };

  it("types at a human pace", () => {
    expect(typed("/brainy trivia", 0, 400)).toBe("");
    expect(typed("/brainy trivia", 400, 400)).toBe("/");
    expect(typed("/brainy trivia", 400 + 60 * 6, 400)).toBe("/brainy");
    expect(typed("/brainy trivia", 99_999, 400)).toBe("/brainy trivia");
  });

  it("sends at the same moment with either app, after the slower one", () => {
    const commands = commandsTimes(text);
    expect(commands.sent).toBe(400 + "/brainy trivia".length * 60 + 800);
    const chatting = chattingTimes(text);
    expect(chatting.mention).toBe("@Br");
    // "@Br", then picking it, then " trivia" is slower than typing "brainy, trivia".
    expect(chatting.sent).toBe(chatting.rest + 7 * 60 + 600);
    // A long name makes Camel's app the slower one.
    const long = chattingTimes({ ...text, name: "a-very-long-bot-name" });
    expect(long.sent).toBe(400 + (20 + 2 + 6) * 60 + 600);
    expect(sceneLengths(text)).toHaveLength(4);
    for (const length of sceneLengths(text)) expect(length).toBeGreaterThan(3000);
  });
});
