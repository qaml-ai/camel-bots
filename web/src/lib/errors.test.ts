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
    [403, "not_a_manager", /Manage Server in that server\. With Manage Channels, use \/camel add/],
    [409, "app_not_installed", /Install it there first/],
    [503, "builder_unavailable", /short break/],
    [500, "internal", /on our side/],
  ];
  for (const [status, code, copy] of cases) expect(errorText(new ApiError(status, code, "name: too long"))).toMatch(copy);
  // Discord's refusals are 502s whose message says what happened, not "on our side".
  expect(errorText(new ApiError(502, "discord", "The bot moved, but its Discord app didn't take its commands. Discord said: Nope."))).toMatch(/^The bot moved/);
  expect(errorText(new TypeError("Failed to fetch"))).toMatch(/couldn't reach/);
  // The platform's limit of agent setups: the server's words (ours, not the code's), not "something went wrong".
  expect(errorText(new ApiError(503, "agent_limit", "camel bots can't set up this bot's agents right now"))).toBe("camel bots can't set up this bot's agents right now");
  // A server the test channel copies, picked before the bot's app is in it: its name stays, the rest is ours.
  expect(errorText(new ApiError(409, "not_added", "The bot's Discord app isn't in Study Hall yet. Add it there first."))).toBe("The bot's Discord app isn't in Study Hall yet. Add it there first.");
  expect(errorText(new ApiError(409, "not_added", "camelBot isn't in Study Hall yet"))).toBe("camelBot isn't in Study Hall yet");
  // Why a server's channels didn't load.
  expect(errorText(new ApiError(409, "app_not_installed", "camel bots is not in that server anymore: install it again"))).toMatch(/isn't in that server anymore/);
  expect(errorText(new ApiError(429, "rate_limited", "Discord is rate limiting this; try again in 5 s"))).toBe("Discord asked us to slow down. Try again in 5 s.");
  expect(errorText(new ApiError(502, "discord_error", "Discord said: Missing Permissions"))).toBe("Discord said: Missing Permissions");
  expect(errorText(new ApiError(503, "discord_unavailable", "Couldn't reach Discord; try again"))).toMatch(/Discord didn't answer/);
  // A code that couldn't be emailed says so in the server's words, though it's a 502.
  expect(errorText(new ApiError(502, "email_send_failed", "We couldn't send the code. Try again in a moment."))).toBe("We couldn't send the code. Try again in a moment.");
  // The server's codes: Cancel on Discord's page is signin_cancelled; the rest didn't finish.
  expect(signinErrorText("signin_cancelled")).toMatch(/You cancelled on Discord/);
  for (const code of ["signin_expired", "discord_refused", "invalid_callback", "signin_failed"]) expect(signinErrorText(code)).toMatch(/didn't finish/);
  // A banned account's sign-in, and everything a banned bot is refused.
  expect(signinErrorText("account_banned")).toBe("This account can't use camelBots.");
  // Discord's 5xx on the code exchange (asked twice): its trouble, not a refusal.
  expect(signinErrorText("discord_unavailable")).toMatch(/Discord is having trouble/);
  expect(errorText(new ApiError(403, "bot_banned", "This bot is banned by the camelBots team, so it stays off."))).toBe("This bot is banned by the camelBots team, so it stays off.");
});
