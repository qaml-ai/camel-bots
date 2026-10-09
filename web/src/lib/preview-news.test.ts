import { expect, it } from "vitest";
import { splitPreviewNews } from "./preview-news";

it("takes the test channel's news off the front of a message", () => {
  expect(splitPreviewNews("<preview-news>\nSince your last message…\n@mochi:\n- #3 the person used /roll\n</preview-news>\n\nit broke")).toEqual({
    news: "Since your last message…\n@mochi:\n- #3 the person used /roll",
    text: "it broke",
  });
  expect(splitPreviewNews("just words")).toEqual({ news: null, text: "just words" });
  // Only at the front, as the server puts it.
  expect(splitPreviewNews("hi <preview-news>\nx\n</preview-news>").news).toBeNull();
});
