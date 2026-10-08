import { expect, it } from "vitest";
import { highlight, highlightLines } from "./highlight";

it("marks keywords, strings, comments, numbers and calls, losing nothing", () => {
  const code = 'export default { async command(e) { return ctx.reply("hi " + 2); } } // done';
  const tokens = highlight(code);
  expect(tokens.map((token) => token.text).join("")).toBe(code);
  const kinds = Object.fromEntries(tokens.filter((token) => token.kind).map((token) => [token.text, token.kind]));
  expect(kinds).toMatchObject({ export: "k", default: "k", async: "k", return: "k", command: "f", reply: "f", '"hi "': "s", "2": "n", "// done": "c" });
});

it("splits a block comment across lines", () => {
  const lines = highlightLines("/* one\ntwo */\nx");
  expect(lines).toHaveLength(3);
  expect(lines[1][0]).toEqual({ text: "two */", kind: "c" });
});
