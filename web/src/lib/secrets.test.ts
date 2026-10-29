import { describe, expect, it } from "vitest";
import { secretName } from "./secrets";

describe("secretName", () => {
  it("makes what's typed a name code reads", () => {
    expect(secretName("stripe key")).toBe("STRIPE_KEY");
    expect(secretName("twitch-client-id")).toBe("TWITCH_CLIENT_ID");
    expect(secretName("gemini.api$key")).toBe("GEMINIAPIKEY");
    expect(secretName("x".repeat(50))).toHaveLength(40);
  });
});
