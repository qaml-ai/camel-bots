import { expect, it } from "vitest";
import { ApiError } from "@/api/types";
import { errorText, signinErrorText } from "./errors";

it("turns every server code into words people can act on", () => {
  const cases: Array<[number, string, RegExp]> = [
    [401, "unauthenticated", /signed out/],
    [403, "csrf", /Reload the page/],
    [404, "not_found", /isn't here anymore/],
    [400, "invalid_request", /didn't look right: name: too long/],
    [409, "conflict", /clashes/],
    [422, "draft_invalid", /Ask the builder to fix it/],
    [422, "manifest_invalid", /commands have a problem/],
    [403, "not_a_manager", /Manage Server/],
    [409, "app_not_installed", /Install it there first/],
    [503, "builder_unavailable", /short break/],
    [500, "internal", /on our side/],
  ];
  for (const [status, code, copy] of cases) expect(errorText(new ApiError(status, code, "name: too long"))).toMatch(copy);
  // Discord's refusals are 502s whose message says what happened, not "on our side".
  expect(errorText(new ApiError(502, "discord", "The bot moved, but its Discord app didn't take its commands. Discord said: Nope."))).toMatch(/^The bot moved/);
  expect(errorText(new TypeError("Failed to fetch"))).toMatch(/couldn't reach/);
  expect(signinErrorText("access_denied")).toMatch(/cancelled/);
  expect(signinErrorText("state_mismatch")).toMatch(/didn't finish/);
});
