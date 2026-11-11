import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AvatarQueue, MOST_BUSY, type AvatarAnswer } from "./avatar-queue";

describe("the avatar queue: busy proxy and picture types", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A queue on the real timer (faked), whose loads are scripted answers, one per ask. */
  const setup = (...answers: AvatarAnswer[]) => {
    const load = vi.fn(async (_src: string) => answers.shift() ?? { status: 404 });
    const show = vi.fn((_blob: Blob) => "blob:made");
    return { queue: new AvatarQueue(load, show), load, show };
  };
  const picture = (type: string): AvatarAnswer => ({ status: 200, type, blob: async () => new Blob() });

  it("shows the letter on a 503, asks again a second later, and ends in the picture", async () => {
    const { queue, load } = setup({ status: 503 }, picture("image/png"));
    queue.want("x");
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.state("x")).toEqual({ status: "letter" });
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(999);
    expect(load).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(load).toHaveBeenCalledTimes(2);
    expect(queue.state("x")).toEqual({ status: "shown", url: "blob:made" });
  });

  it("waits the same fallback for a 503 with no retry-after as for a 429", async () => {
    for (const status of [429, 503]) {
      const { queue, load } = setup({ status }, picture("image/png"));
      queue.want("x");
      await vi.advanceTimersByTimeAsync(999);
      expect(load).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(load).toHaveBeenCalledTimes(2);
    }
  });

  it("asks at most five times when each answer is a 503, then keeps the letter, even when wanted again (security round two, item 2)", async () => {
    const busy = { status: 503 };
    const { queue, load } = setup(busy, busy, busy, busy, busy, picture("image/png"));
    queue.want("x");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(MOST_BUSY);
    expect(MOST_BUSY).toBe(5);
    expect(queue.state("x")).toEqual({ status: "letter" });
    // Off screen and back: still the letter, and no sixth ask.
    queue.want("x")();
    queue.want("x");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(load).toHaveBeenCalledTimes(5);
    expect(queue.state("x")).toEqual({ status: "letter" });
  });

  it("ends in the picture when the fifth ask is the one that loads, and never stops asking after a 429", async () => {
    const busy = { status: 503 }, slow = { status: 429 };
    const four = setup(busy, busy, busy, busy, picture("image/png"));
    four.queue.want("x");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(four.load).toHaveBeenCalledTimes(5);
    expect(four.queue.state("x")).toEqual({ status: "shown", url: "blob:made" });
    const many = setup(slow, slow, slow, slow, slow, slow, slow, picture("image/png"));
    many.queue.want("x");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(many.load).toHaveBeenCalledTimes(8);
    expect(many.queue.state("x")).toEqual({ status: "shown", url: "blob:made" });
  });

  it("does not ask again for a 503 once the row is gone", async () => {
    const { queue, load } = setup({ status: 503 }, picture("image/png"));
    const stop = queue.want("x");
    await vi.advanceTimersByTimeAsync(0);
    stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it.each(["image/svg+xml", "image/svg+xml; charset=utf-8", "text/html", "IMAGE/SVG+XML", "image/x-icon", ""])("shows the letter, makes no blob and does not retry for %j", async type => {
    const { queue, load, show } = setup(picture(type));
    queue.want("x");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(queue.state("x")).toEqual({ status: "letter" });
    expect(show).not.toHaveBeenCalled();
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("shows a picture with no type at all as the letter", async () => {
    const { queue, show } = setup({ status: 200, blob: async () => new Blob() });
    queue.want("x");
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.state("x")).toEqual({ status: "letter" });
    expect(show).not.toHaveBeenCalled();
  });

  it.each(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif", "Image/PNG; charset=binary"])("makes a picture for %s", async type => {
    const { queue, show } = setup(picture(type));
    queue.want("x");
    await vi.advanceTimersByTimeAsync(0);
    expect(queue.state("x")).toEqual({ status: "shown", url: "blob:made" });
    expect(show).toHaveBeenCalledTimes(1);
  });
});
