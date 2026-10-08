import { expect, test, vi } from "vitest";
import { releaseBuilderChat, startBuilderChat, takeBuilderChat } from "./builder-start";
import type { BuilderChat } from "./contract";
import { api } from "./index";

vi.mock("./index", () => ({ api: { builder: vi.fn() } }));

test("the page takes the chat its route started; the route starts no other while the page holds it", async () => {
  const made: Array<{ id: string | undefined; destroyed: boolean }> = [];
  vi.mocked(api.builder).mockImplementation(async (id) => {
    const chat = { id, destroyed: false };
    made.push(chat);
    return { destroy: () => { chat.destroyed = true; } } as unknown as BuilderChat;
  });
  startBuilderChat("b1");
  startBuilderChat("b1");
  const started = takeBuilderChat("b1");
  expect(made.map((chat) => chat.id)).toEqual(["b1"]);
  // Its search changed: the loader runs again.
  startBuilderChat("b1");
  expect(made).toHaveLength(1);
  releaseBuilderChat("b1");
  // Another bot, never taken, then a third: the second is dropped.
  startBuilderChat("b2");
  startBuilderChat("b3");
  await started;
  await new Promise((resolve) => setTimeout(resolve));
  expect(made.map((chat) => [chat.id, chat.destroyed])).toEqual([["b1", false], ["b2", true], ["b3", false]]);
  // Taken by a page that was not started by its route: made then.
  await takeBuilderChat("b4");
  expect(made.at(-1)!.id).toBe("b4");
});
