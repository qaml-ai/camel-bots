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

import { normalizeSecretHosts } from "@shared/secret-hosts";
it("validates comma-separated hosts for the secret form", () => {
  expect(normalizeSecretHosts("api.stripe.com, *.example.com".split(","))).toEqual(["api.stripe.com", "*.example.com"]);
  expect(normalizeSecretHosts([])).toEqual([]);
  for (const text of ["*", "com", "*.co.uk", "127.0.0.1", "localhost", "api.stripe.com,", "https://api.stripe.com", "api.stripe.com:443"]) expect(() => normalizeSecretHosts(text.split(","))).toThrow();
});
