import { describe, expect, it } from "vitest";
import { appJoined } from "./app-joined";

const managed = [{ id: "a", canManage: true }, { id: "b", canManage: true }, { id: "c", canManage: true }, { id: "theirs", canManage: false }];

describe("appJoined", () => {
  it("says nothing until the servers it was in are known", () => {
    expect(appJoined(null, ["a"], managed)).toEqual({ guild: null, unlisted: [] });
    expect(appJoined(new Set(), undefined, managed)).toEqual({ guild: null, unlisted: [] });
    expect(appJoined(new Set(), ["a"], undefined)).toEqual({ guild: null, unlisted: [] });
  });

  it("doesn't count a server it was in already", () => {
    expect(appJoined(new Set(["a", "b"]), ["a", "b"], managed)).toEqual({ guild: null, unlisted: [] });
    expect(appJoined(new Set(["a", "b"]), ["a"], managed)).toEqual({ guild: null, unlisted: [] });
  });

  it("finds the server it joined", () => {
    expect(appJoined(new Set(["a"]), ["a", "b"], managed).guild).toBe("b");
    expect(appJoined(new Set(), ["c"], managed).guild).toBe("c");
  });

  it("of several, takes the one waited for, else the first", () => {
    expect(appJoined(new Set(["a"]), ["a", "b", "c"], managed).guild).toBe("b");
    expect(appJoined(new Set(["a"]), ["a", "b", "c"], managed, "c").guild).toBe("c");
    expect(appJoined(new Set(["a"]), ["a", "b", "c"], managed, "a").guild).toBe("b");
  });

  it("doesn't move to a server they can't pick a channel in", () => {
    expect(appJoined(new Set(), ["theirs"], managed)).toEqual({ guild: null, unlisted: [] });
  });

  it("says which joined servers their list doesn't have, to fetch it again", () => {
    expect(appJoined(new Set(["a"]), ["a", "new", "b"], managed)).toEqual({ guild: "b", unlisted: ["new"] });
  });
});
