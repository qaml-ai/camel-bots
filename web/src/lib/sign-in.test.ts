import { describe, expect, it } from "vitest";
import { signInReturn, signInUrl } from "./sign-in";

describe("signing in comes back to the page it started from", () => {
  it("keeps the path and query", () => {
    expect(signInUrl({ pathname: "/new", search: "" })).toBe("/auth/discord?next=%2Fnew");
    expect(signInUrl({ pathname: "/bots/b123", search: "?tab=logs" })).toBe("/auth/discord?next=%2Fbots%2Fb123%3Ftab%3Dlogs");
    expect(signInUrl({ pathname: "/", search: "" })).toBe("/auth/discord");
    expect(signInReturn({ pathname: "/new", search: "?fast" })).toBe("/new?fast");
  });

  it("drops the last sign-in's error", () => {
    expect(signInReturn({ pathname: "/", search: "?signinError=signin_cancelled" })).toBe("/");
    expect(signInReturn({ pathname: "/new", search: "?signinError=signin_expired&x=1" })).toBe("/new?x=1");
  });

  it("never leaves the app", () => {
    expect(signInUrl({ pathname: "//evil.example/x", search: "" })).toBe("/auth/discord");
    expect(signInUrl({ pathname: "/\\evil.example", search: "" })).toBe("/auth/discord");
    expect(signInReturn({ pathname: "https://evil.example/", search: "" })).toBe("/");
  });
});
