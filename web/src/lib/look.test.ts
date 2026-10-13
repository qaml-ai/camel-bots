import { describe, expect, it } from "vitest";
import { camelLook, LOOK_LIMITS, ownLookChanges } from "./look";

describe("a new bot's look on Camel's app", () => {
  it("is its picture, with a banner and an About me only when there are any", () => {
    expect(camelLook("data:image/png;base64,AA", {})).toEqual({ avatar: "data:image/png;base64,AA" });
    expect(camelLook("data:image/png;base64,AA", { banner: "data:image/png;base64,BB", about: "  Rolls dice.  " })).toEqual({
      avatar: "data:image/png;base64,AA",
      banner: "data:image/png;base64,BB",
      bio: "Rolls dice.",
    });
    // An About me of only spaces is none.
    expect(camelLook("data:image/png;base64,AA", { about: "   " })).toEqual({ avatar: "data:image/png;base64,AA" });
  });

  it("keeps Discord's limits", () => {
    expect(LOOK_LIMITS).toEqual({ name: 32, bio: 190, appAbout: 400 });
  });
});

describe("your own app's look at Create", () => {
  const app = { name: "Marble", description: "Rolls marbles." };

  it("sends only what changed: the bot user's name, picture and banner, and its About me apart", () => {
    expect(ownLookChanges(app, { name: "Marble" })).toEqual({ user: {} });
    expect(ownLookChanges(app, { name: " Marbles ", avatar: "data:image/png;base64,AA", banner: "data:image/png;base64,BB", about: "Rolls marbles, fast. " })).toEqual({
      user: { name: "Marbles", avatar: "data:image/png;base64,AA", banner: "data:image/png;base64,BB" },
      about: "Rolls marbles, fast.",
    });
  });

  it("removes a banner with null, and leaves an unchanged About me out", () => {
    expect(ownLookChanges(app, { name: "Marble", banner: null, about: "Rolls marbles." })).toEqual({ user: { banner: null } });
    // Cleared: the About me goes empty in Discord too.
    expect(ownLookChanges(app, { name: "Marble", about: "" })).toEqual({ user: {}, about: "" });
  });
});
