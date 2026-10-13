import { describe, expect, it } from "vitest";
import { ABOUT_ME_RESERVED, camelLook, LOOK_LIMITS, ownLookChanges } from "./look";

describe("a new bot's look on Camel's app", () => {
  it("is its picture, with a banner and an About me only when there are any, one image a save", () => {
    expect(camelLook("data:image/png;base64,AA", {})).toEqual([{ avatar: "data:image/png;base64,AA" }]);
    expect(camelLook("data:image/png;base64,AA", { banner: "data:image/png;base64,BB", about: "  Rolls dice.  " })).toEqual([
      { avatar: "data:image/png;base64,AA", bio: "Rolls dice." },
      { banner: "data:image/png;base64,BB" },
    ]);
    // An About me of only spaces is none.
    expect(camelLook("data:image/png;base64,AA", { about: "   " })).toEqual([{ avatar: "data:image/png;base64,AA" }]);
  });

  it("keeps Discord's limits, less what's kept for camelBots' own line (none yet)", () => {
    expect(ABOUT_ME_RESERVED).toBe(0);
    expect(LOOK_LIMITS).toEqual({ name: 32, bio: 190, appAbout: 400 });
  });
});

describe("your own app's look at Create", () => {
  const app = { name: "Marble", description: "Rolls marbles." };

  it("sends only what changed: the bot user's name and picture, its banner apart (one image a request), and its About me apart", () => {
    expect(ownLookChanges(app, { name: "Marble" })).toEqual({ user: {} });
    expect(ownLookChanges(app, { name: " Marbles ", avatar: "data:image/png;base64,AA", banner: "data:image/png;base64,BB", about: "Rolls marbles, fast. " })).toEqual({
      user: { name: "Marbles", avatar: "data:image/png;base64,AA" },
      banner: "data:image/png;base64,BB",
      about: "Rolls marbles, fast.",
    });
  });

  it("never puts two images in one request: the server takes 1 MB, and each image may be 700 KB", () => {
    const big = `data:image/jpeg;base64,${"A".repeat(900_000)}`;
    const { user, banner } = ownLookChanges(app, { name: "Marble", avatar: big, banner: big });
    for (const body of [user, { banner }]) expect(JSON.stringify(body).length).toBeLessThan(1 << 20);
    for (const patch of camelLook(big, { banner: big, about: "Rolls marbles." })) expect(JSON.stringify(patch).length).toBeLessThan(1 << 20);
  });

  it("removes a banner with null, and leaves an unchanged About me out", () => {
    expect(ownLookChanges(app, { name: "Marble", banner: null, about: "Rolls marbles." })).toEqual({ user: {}, banner: null });
    // Cleared: the About me goes empty in Discord too.
    expect(ownLookChanges(app, { name: "Marble", about: "" })).toEqual({ user: {}, about: "" });
  });
});
