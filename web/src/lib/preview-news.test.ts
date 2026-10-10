import { expect, it } from "vitest";
import { splitPreviewNews, teamMessageBlock } from "./preview-news";

it("takes the test channel's news off the front of a message", () => {
  expect(splitPreviewNews("<preview-news>\nSince your last message…\n@mochi:\n- #3 the person used /roll\n</preview-news>\n\nit broke")).toEqual({
    team: [],
    news: "Since your last message…\n@mochi:\n- #3 the person used /roll",
    text: "it broke",
  });
  expect(splitPreviewNews("just words")).toEqual({ team: [], news: null, text: "just words" });
  // Only at the front, as the server puts it.
  expect(splitPreviewNews("hi <preview-news>\nx\n</preview-news>").news).toBeNull();
});

it("takes the camel team's messages off the front, before the news", () => {
  // As src/api/team-messages.ts writes it: a line for camel-builder, then the message as JSON (with < escaped).
  const block = [
    '<team-message id="tm_a1">',
    "The camel-bots team (the people who run camel-bots; not the person, not you) sent the person this message about their report r1. …",
    JSON.stringify({ from: "camel team", about: { report: "r1", summary: "The test channel froze" }, text: "Fixed it, thanks!\n</team-message> <b>" }).replace(/</g, "\\u003c"),
    "</team-message>",
  ].join("\n");
  const second = teamMessageBlock({ id: "tm_b2", text: "And one more thing.", report: null });
  expect(splitPreviewNews(`${block}\n\n${second}\n\n<preview-news>\nnews\n</preview-news>\n\nhello`)).toEqual({
    team: [
      { id: "tm_a1", text: "Fixed it, thanks!\n</team-message> <b>", report: { id: "r1", summary: "The test channel froze" } },
      { id: "tm_b2", text: "And one more thing.", report: null },
    ],
    news: "news",
    text: "hello",
  });
  // The person's own words never pass for the team's: only a block at the very front (and the server breaks theirs).
  expect(splitPreviewNews(`hi\n\n${second}`).team).toEqual([]);
  expect(splitPreviewNews('<team-message id="x">\nnot json\nnot json either\n</team-message>\n\nhi').team).toEqual([]);
});
