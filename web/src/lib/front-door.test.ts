import { describe, expect, it } from "vitest";
import { frontDoorSource, frontDoorVisit } from "./front-door";

const origin = "https://bots.camelai.com";

describe("how a visit to the front door came", () => {
  it("direct: no source and no other site (typed, a bookmark, Discord's app)", () => {
    expect(frontDoorSource({ search: "", referrer: "", origin })).toBe("direct");
    // From a page of this app (a reload): not another site.
    expect(frontDoorSource({ search: "", referrer: "https://bots.camelai.com/bots/b1", origin })).toBe("direct");
    expect(frontDoorSource({ search: "?fast", referrer: "not a url", origin })).toBe("direct");
  });

  it("ref: a link with a source the server keeps, whatever the referrer", () => {
    expect(frontDoorSource({ search: "?ref=nav-login", referrer: "https://camelai.com/", origin })).toBe("ref");
    // One the server wouldn't keep counts as none.
    expect(frontDoorSource({ search: "?ref=a%2Fb", referrer: "", origin })).toBe("direct");
  });

  it("referrer: from another site's page", () => {
    expect(frontDoorSource({ search: "", referrer: "https://www.google.com/", origin })).toBe("referrer");
    expect(frontDoorSource({ search: "", referrer: "https://discord.com/channels/1/2", origin })).toBe("referrer");
  });

  it("retry: back from a sign-in that didn't finish, which isn't a new visit", () => {
    expect(frontDoorSource({ search: "?signinError=signin_cancelled", referrer: "https://discord.com/", origin })).toBe("retry");
    expect(frontDoorSource({ search: "?signinError=signin_expired&ref=nav-login", referrer: "", origin })).toBe("retry");
  });
});

describe("which loads of the page count as a visit", () => {
  const at = { search: "?ref=nav-login", referrer: "https://camelai.com/", origin };
  it("a page opened counts with its source", () => {
    expect(frontDoorVisit({ ...at, navigation: "navigate" })).toBe("ref");
    // A browser without navigation timing: as opened.
    expect(frontDoorVisit({ ...at, navigation: undefined })).toBe("ref");
  });

  it("a reload is the same visit again: not counted", () => {
    expect(frontDoorVisit({ ...at, navigation: "reload" })).toBeNull();
  });

  it("Back or Forward (Back from Discord's sign-in) is a retry, not a new visit", () => {
    expect(frontDoorVisit({ ...at, navigation: "back_forward" })).toBe("retry");
  });
});
