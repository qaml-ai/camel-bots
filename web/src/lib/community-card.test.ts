import { describe, expect, it } from "vitest";
import { meSchema } from "@/api/types";
import { communityCardOn } from "./community-card";

const me = (communityCard: unknown) => meSchema.parse({ id: "u1", name: "Rowan", communityCard });
const live = { id: "bot_mochi", releasedVersion: 1 };

describe("communityCardOn", () => {
  it("is the bucket on the card's own bot, while it's live", () => {
    expect(communityCardOn(me({ botId: "bot_mochi", bucket: "shown" }), live)).toBe("shown");
    expect(communityCardOn(me({ botId: "bot_mochi", bucket: "holdout" }), live)).toBe("holdout");
  });
  it("is nothing on another bot's page, or its bot unpublished", () => {
    expect(communityCardOn(me({ botId: "bot_mochi", bucket: "shown" }), { id: "bot_penny", releasedVersion: 2 })).toBeNull();
    expect(communityCardOn(me({ botId: "bot_mochi", bucket: "shown" }), { id: "bot_mochi", releasedVersion: null })).toBeNull();
  });
  it("is nothing without a card: none, closed (null), a server from before it, or signed out", () => {
    expect(communityCardOn(me(null), live)).toBeNull();
    expect(communityCardOn(me(undefined), live)).toBeNull();
    expect(communityCardOn(null, live)).toBeNull();
  });
  it("reads a bucket it doesn't know as no card", () => {
    expect(me({ botId: "bot_mochi", bucket: "later" }).communityCard).toBeNull();
    expect(communityCardOn(me({ botId: "bot_mochi", bucket: "later" }), live)).toBeNull();
  });
});
