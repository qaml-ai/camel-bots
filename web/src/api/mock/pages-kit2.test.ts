import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ApiError } from "../types";
import { kit2Book, kit2Call, kit2Data } from "./pages-kit2";
import { KIT2_TREES } from "./pages-kit2-trees";

const FIXTURES = fileURLToPath(new URL("../../../../tests/fixtures/pages/kit2", import.meta.url));

describe("the mock's kit 2 pages", () => {
  it("are the compiled fixtures, byte for byte", () => {
    const files = readdirSync(FIXTURES).filter(name => name.endsWith(".json")).sort();
    expect(KIT2_TREES.map(tree => `${tree.id}.json`)).toEqual(files);
    for (const tree of KIT2_TREES) expect(JSON.stringify(tree)).toBe(JSON.stringify(JSON.parse(readFileSync(path.join(FIXTURES, `${tree.id}.json`), "utf8"))));
  });
});

describe("the moderation page's data", () => {
  const book = kit2Book(Date.UTC(2026, 10, 10, 15, 0));
  const read = (name: string, args: Record<string, unknown>) => kit2Data(book, name, args, "guildAdmin") as { rows: Array<Record<string, unknown>>; total: number };
  it("has 1,240 cases and 300 people, ten to a page, newest first", () => {
    const all = read("moderation_cases", { view: "all", what: "all", by: "all", when: "all", page: 1, limit: 10 });
    expect(all.total).toBe(1240);
    expect(all.rows).toHaveLength(10);
    expect(all.rows[0]!.case_line).toBe("Case 1240");
    const people = read("moderation_people", { who: "all", page: 1, limit: 10 });
    expect(people.total).toBeLessThanOrEqual(300);
    expect(people.total).toBeGreaterThan(0);
  });
  it("answers the page it was asked for, past the end too, with the true total", () => {
    const past = read("moderation_cases", { view: "all", page: 999, limit: 10 });
    expect(past.rows).toEqual([]);
    expect(past.total).toBe(1240);
  });
  it("has a raid going on", () => {
    expect((kit2Data(book, "moderation_overview", {}, "guildAdmin") as { raid: { accounts: number } | null }).raid?.accounts).toBe(37);
  });
  it("refuses to ban mika, in the bot's words", () => {
    const mika = read("moderation_people", { who: "all", q: "mika", page: 1, limit: 10 }).rows.find(row => row.name === "mika")!;
    let thrown: unknown;
    try { kit2Call(book, "moderation_act", { member: mika.user_id, what: "ban" }, "guildAdmin"); } catch (error) { thrown = error; }
    expect(thrown).toBeInstanceOf(ApiError);
    expect((thrown as ApiError).code).toBe("refused");
    expect((thrown as ApiError).message).toMatch(/^Discord won't let the bot ban mika\./);
  });
  it("answers a member without the right as the server does: 403, not the bot's words", () => {
    let thrown: unknown;
    try { kit2Data(book, "moderation_overview", {}, "member"); } catch (error) { thrown = error; }
    expect((thrown as ApiError).status).toBe(403);
  });
});
