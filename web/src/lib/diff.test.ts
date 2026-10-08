import { expect, it } from "vitest";
import { diffLines, diffStats, foldDiff } from "./diff";

const sides = (lines: ReturnType<typeof diffLines>) => ({
  before: lines.filter((line) => line.kind !== "add").map((line) => line.text),
  after: lines.filter((line) => line.kind !== "del").map((line) => line.text),
});

it("diffs lines with numbers on each side", () => {
  expect(diffLines("a\nb\nc\n", "a\nx\nc\nd\n")).toEqual([
    { kind: "same", text: "a", oldLine: 1, newLine: 1 },
    { kind: "del", text: "b", oldLine: 2 },
    { kind: "add", text: "x", newLine: 2 },
    { kind: "same", text: "c", oldLine: 3, newLine: 3 },
    { kind: "add", text: "d", newLine: 4 },
  ]);
  expect(diffLines("", "a")).toEqual([{ kind: "add", text: "a", newLine: 1 }]);
  expect(diffStats(diffLines("a\nb", "b\nc"))).toEqual({ added: 1, removed: 1 });
});

it("always rebuilds both sides, with as few edits as an LCS allows", () => {
  // A small seeded generator: texts of a few repeated lines, so they share a lot.
  let seed = 7;
  const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const text = () => Array.from({ length: Math.floor(random() * 30) }, () => "abcd"[Math.floor(random() * 4)]).join("\n");
  for (let run = 0; run < 500; run++) {
    const [before, after] = [text(), text()];
    const lines = diffLines(before, after);
    const { before: old, after: next } = sides(lines);
    expect(old.join("\n")).toBe(before);
    expect(next.join("\n")).toBe(after);
    // Minimal: the kept lines are a longest common subsequence.
    const a = before ? before.split("\n") : [];
    const b = after ? after.split("\n") : [];
    const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    expect(lines.filter((line) => line.kind === "same").length).toBe(lcs[0][0]);
  }
});

it("folds unchanged runs beyond the context", () => {
  const before = Array.from({ length: 20 }, (_, index) => `line ${index}`).join("\n");
  const rows = foldDiff(diffLines(before, before.replace("line 10", "changed")), 2);
  expect(rows.map((row) => (row.kind === "fold" ? `…${row.count}` : row.kind))).toEqual(["…8", "same", "same", "del", "add", "same", "same", "…7"]);
});
