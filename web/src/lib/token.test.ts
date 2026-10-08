import { describe, expect, it } from "vitest";
import { looksLikeToken } from "./token";

// Made-up tokens, put together here so no token-shaped string sits in the source.
const token = (...parts: string[]) => parts.join(".");
const id = btoa("1300000000000000042").replace(/=+$/, "");

describe("looksLikeToken", () => {
  it("takes the bot token shapes Discord has used", () => {
    expect(looksLikeToken(token(id, "GmOcK1", "x".repeat(27)))).toBe(true);
    expect(looksLikeToken(token(id, "GmOcK1", "x_y-z".repeat(8)))).toBe(true);
    expect(looksLikeToken(token(btoa("130000000000000004").replace(/=+$/, ""), "XyZ12a", "a".repeat(38)))).toBe(true);
  });
  it("takes anything the server takes: its shortest and longest parts, and a Bot prefix", () => {
    expect(looksLikeToken(token("a".repeat(18), "b".repeat(4), "c".repeat(20)))).toBe(true);
    expect(looksLikeToken(token("a".repeat(40), "b".repeat(12), "c".repeat(64)))).toBe(true);
    expect(looksLikeToken(`Bot ${token(id, "GmOcK1", "x".repeat(27))}`)).toBe(true);
  });
  it("stays lenient about shapes Discord might use next", () => {
    expect(looksLikeToken(token(id, "GmOcK1", "x".repeat(27), "extra"))).toBe(true);
    expect(looksLikeToken(token("a+b/c=".repeat(4), "GmOcK1", "x".repeat(27)))).toBe(true);
    expect(looksLikeToken(`  ${token(id, "GmOcK1", "x".repeat(27))}\n`)).toBe(true);
  });
  it("catches what's obviously something else", () => {
    expect(looksLikeToken("")).toBe(false);
    // The client secret, the application ID and the public key, from the same Developer Portal.
    expect(looksLikeToken("x".repeat(32))).toBe(false);
    expect(looksLikeToken("1300000000000000042")).toBe(false);
    expect(looksLikeToken("f".repeat(64))).toBe(false);
    expect(looksLikeToken("https://discord.com/developers/applications/1300000000000000042/bot")).toBe(false);
    expect(looksLikeToken("here is my token, thanks")).toBe(false);
    expect(looksLikeToken(token(id, "GmOcK1"))).toBe(false);
    expect(looksLikeToken(token(id, "Gm OcK1", "x".repeat(27)))).toBe(false);
    expect(looksLikeToken("v1.2.3")).toBe(false);
  });
});
