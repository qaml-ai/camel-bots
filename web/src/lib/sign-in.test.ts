import { describe, expect, it } from "vitest";
import { signInRef, signInReturn, signInUrl } from "./sign-in";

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

  it("carries the link's source when the server would keep it, and takes it off the way back", () => {
    // The sales site's LOG IN: `/?ref=nav-login`.
    expect(signInUrl({ pathname: "/", search: "?ref=nav-login" })).toBe("/auth/discord?ref=nav-login");
    expect(signInUrl({ pathname: "/", search: "?ref=Footer-Login_2.0" })).toBe("/auth/discord?ref=Footer-Login_2.0");
    expect(signInUrl({ pathname: "/bots/b123", search: "?tab=logs&ref=login-page" })).toBe("/auth/discord?next=%2Fbots%2Fb123%3Ftab%3Dlogs&ref=login-page");
    expect(signInUrl({ pathname: "/", search: "?signinError=signin_cancelled&ref=nav-login" })).toBe("/auth/discord?ref=nav-login");
    expect(signInReturn({ pathname: "/", search: "?ref=nav-login" })).toBe("/");
    expect(signInRef("?ref=nav-login")).toBe("nav-login");
    expect(signInRef("?ref=" + "x".repeat(64))).toBe("x".repeat(64));
  });

  it("an invalid source, or none, changes nothing", () => {
    for (const bad of ["", "a%20b", "x".repeat(65), "%3Cb%3E", "a%2Fb", "a%26next%3D%2F%2Fevil.example", "na%C3%AFve"]) {
      expect(signInRef(`?ref=${bad}`)).toBeNull();
      // As before this change: the whole query comes back, ref and all, and the sign-in has no ref of its own.
      expect(signInUrl({ pathname: "/", search: `?ref=${bad}` })).toBe(`/auth/discord?next=${encodeURIComponent(`/?ref=${bad}`)}`);
    }
    expect(signInRef("")).toBeNull();
    expect(signInRef("?fast")).toBeNull();
    expect(signInUrl({ pathname: "/", search: "?fast" })).toBe("/auth/discord?next=%2F%3Ffast");
  });

  it("from the sign-in page's button, carries the Terms' version it agrees to, after the rest", () => {
    expect(signInUrl({ pathname: "/", search: "" }, { agree: "2026-10-19" })).toBe("/auth/discord?agree=2026-10-19");
    expect(signInUrl({ pathname: "/new", search: "?ref=nav-login" }, { agree: "2026-10-19" })).toBe("/auth/discord?next=%2Fnew&ref=nav-login&agree=2026-10-19");
    expect(signInUrl({ pathname: "/bots/b123", search: "?tab=logs" }, { agree: "2026-10-19" })).toBe("/auth/discord?next=%2Fbots%2Fb123%3Ftab%3Dlogs&agree=2026-10-19");
    // Anything else signing in (no agree): as before.
    expect(signInUrl({ pathname: "/new", search: "" }, {})).toBe("/auth/discord?next=%2Fnew");
    expect(signInUrl({ pathname: "/", search: "" }, { agree: "" })).toBe("/auth/discord");
  });

  it("from a public bot's dashboard, comes back to it and says so in place of the address's source", () => {
    expect(signInUrl({ pathname: "/b/k3j9x0qz2m/dashboard", search: "" }, { agree: "2026-10-19", ref: "dash-k3j9x0qz2m" }))
      .toBe("/auth/discord?next=%2Fb%2Fk3j9x0qz2m%2Fdashboard&ref=dash-k3j9x0qz2m&agree=2026-10-19");
    // The server and the page open come back too; the address's own source gives way.
    expect(signInUrl({ pathname: "/b/demo/dashboard", search: "?server=900000000000000002&ref=discord-roll" }, { ref: "dash-demo" }))
      .toBe("/auth/discord?next=%2Fb%2Fdemo%2Fdashboard%3Fserver%3D900000000000000002&ref=dash-demo");
    // One the server wouldn't keep is left out, and the address's stands.
    expect(signInUrl({ pathname: "/b/x/dashboard", search: "?ref=nav-login" }, { ref: "dash-<b>" })).toBe("/auth/discord?next=%2Fb%2Fx%2Fdashboard&ref=nav-login");
    expect(signInUrl({ pathname: "/b/x/dashboard", search: "" }, { ref: "" })).toBe("/auth/discord?next=%2Fb%2Fx%2Fdashboard");
  });

  it("never leaves the app", () => {
    expect(signInUrl({ pathname: "//evil.example/x", search: "" })).toBe("/auth/discord");
    expect(signInUrl({ pathname: "/\\evil.example", search: "" })).toBe("/auth/discord");
    expect(signInReturn({ pathname: "https://evil.example/", search: "" })).toBe("/");
  });
});
