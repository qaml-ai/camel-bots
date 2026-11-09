// What people read when Discord fails (src/discord/apps.ts discordMessage and discordFailure; src/api/bots.ts
// refusalError): Discord's own answer, or what happened (a rate limit, no answer), never our internal text, which is
// logged instead.
import { test } from "node:test";
import assert from "node:assert/strict";
import { channelsError, refusalError } from "../src/api/bots.ts";
import { ApiError } from "../src/api/http.ts";
import { DiscordApiError, DiscordTimeoutError, ManifestError, MoveIncomplete, QueueFullError, RateLimitedError, discordFailure, discordMessage } from "../src/discord/index.ts";
import { fieldErrors } from "../src/discord/rest.ts";

/** What `work` logged with console.error, as parsed JSON lines. */
function logged(work: () => void): Array<Record<string, unknown>> {
  const lines: string[] = [];
  const error = console.error;
  console.error = (line: string) => void lines.push(line);
  try { work(); } finally { console.error = error; }
  return lines.map(line => JSON.parse(line));
}

const refused = new DiscordApiError("PUT", "/applications/1/commands", 400, { code: 50035, message: "Invalid Form Body", errors: { 0: { name: { _errors: [{ message: "Must be 32 or fewer in length." }] } } } });
const limited = new RateLimitedError("/applications/1/commands", 30_000);
const silent = new DiscordTimeoutError("GET /applications/1/commands", 15_000);

test("Discord's answer as it said it; a rate limit or no answer said plainly; anything else said generically, and logged", () => {
  assert.equal(discordMessage(refused), "Must be 32 or fewer in length.");
  assert.equal(discordMessage(new DiscordApiError("GET", "/x", 503, null)), "Discord answered 503");
  assert.equal(discordMessage(limited), "Discord is rate limiting this; try again in 30 s");
  assert.equal(discordMessage(silent), "Discord didn't answer in time; try again");
  for (const internal of [new TypeError("fetch failed"), new QueueFullError(1000)]) {
    let said = "";
    const lines = logged(() => { said = discordMessage(internal); });
    assert.equal(said, "Something went wrong talking to Discord; try again");
    assert.deepEqual(lines, [{ type: "discord_call_failed", error: `${internal.name}: ${internal.message}` }]);
  }
  // With what failed: Discord's answer follows it; anything else says "Discord" itself, once.
  assert.equal(discordFailure("Discord couldn't check the token", refused), "Discord couldn't check the token: Must be 32 or fewer in length.");
  assert.equal(discordFailure("Discord couldn't check the token", silent), "Discord didn't answer in time; try again");
  assert.equal(discordFailure("Discord couldn't list the bot's servers", limited), "Discord is rate limiting this; try again in 30 s");
  // Which call, and whose app, are in the log.
  let said = "";
  const lines = logged(() => { said = discordFailure("Discord couldn't be asked", new TypeError("fetch failed"), "700000000000000001"); });
  assert.equal(said, "Something went wrong talking to Discord; try again");
  assert.deepEqual(lines, [{ type: "discord_call_failed", what: "Discord couldn't be asked", app: "700000000000000001", error: "TypeError: fetch failed" }]);
  assert.deepEqual(logged(() => discordFailure("Discord couldn't check the token", new TypeError("fetch failed"))), [{ type: "discord_call_failed", what: "Discord couldn't check the token", error: "TypeError: fetch failed" }]);
});

test("after a move: Discord's answer quoted, a rate limit said once, and an unknown failure logged with its step", () => {
  const message = (error: unknown) => (refusalError(error, "b1") as ApiError).message;
  assert.equal(message(new MoveIncomplete("app", refused)), "The bot moved, but its Discord app didn't take its commands. Discord said: Must be 32 or fewer in length. Move it there again to retry.");
  const rateLimited = message(new MoveIncomplete("servers", limited));
  assert.equal(rateLimited, "The bot moved, but its commands in its servers couldn't be updated. Discord is rate limiting this; try again in 30 s. Move it there again to retry.");
  assert.doesNotMatch(rateLimited, /Discord said: Discord/);
  assert.equal(message(new MoveIncomplete("old app", silent)), "The bot moved, with its commands where it is now, but its old Discord app's commands couldn't be removed (they reach no bot). Discord didn't answer in time.");
  // Not after a move (creating a bot under an app, say): "Discord" once, too.
  assert.equal(message(refused), "The bot's commands couldn't be set up. Discord said: Must be 32 or fewer in length.");
  assert.equal(message(limited), "The bot's commands couldn't be set up. Discord is rate limiting this; try again in 30 s.");
  assert.equal(message(silent), "The bot's commands couldn't be set up. Discord didn't answer in time; try again.");
  for (const error of [refused, limited, silent]) assert.doesNotMatch(message(error), /Discord.*Discord/);

  // Ours to look into: logged with the bot and the step; the person reads only that something went wrong.
  let error: unknown;
  const lines = logged(() => { error = refusalError(new MoveIncomplete("servers", new TypeError("Cannot read properties of undefined")), "b1"); });
  assert.deepEqual([(error as ApiError).status, (error as ApiError).message], [502, "The bot moved, but its commands in its servers couldn't be updated. Something went wrong on our side. Move it there again to retry."]);
  assert.deepEqual(lines, [{ type: "move_sync_failed", bot: "b1", step: "servers", error: "TypeError: Cannot read properties of undefined" }]);
  // Discord's answers, timeouts and the bot's own manifest are not ours to log.
  assert.deepEqual(logged(() => { refusalError(new MoveIncomplete("app", refused), "b1"); refusalError(new MoveIncomplete("app", silent), "b1"); refusalError(new MoveIncomplete("app", new ManifestError(["too many commands"])), "b1"); }), []);
  assert.equal((refusalError(new MoveIncomplete("app", new ManifestError(["too many commands"])), "b1") as ApiError).status, 422);
});

test("a guild's channels Discord didn't list: not in the server, a rate limit, Discord's other answers, no answer", () => {
  const answer = (error: unknown, own = false) => { const failure = channelsError(error, own); return [failure.status, failure.code, failure.message]; };
  const kicked = new DiscordApiError("GET", "/guilds/1/channels", 403, { code: 50001, message: "Missing Access" });
  assert.deepEqual(answer(kicked), [409, "app_not_installed", "camel bots is not in that server anymore: install it again"]);
  assert.deepEqual(answer(kicked, true), [409, "app_not_installed", "The bot's Discord app is not in that server: add it first"]);
  assert.equal(answer(new DiscordApiError("GET", "/guilds/1/channels", 404, { code: 10004, message: "Unknown Guild" }))[1], "app_not_installed");
  assert.deepEqual(answer(new DiscordApiError("GET", "/guilds/1/channels", 403, { code: 50013, message: "Missing Permissions" })), [502, "discord_error", "Discord said: Missing Permissions"]);
  assert.deepEqual(answer(new RateLimitedError("/guilds/1/channels", 4_200)), [429, "rate_limited", "Discord is rate limiting this; try again in 5 s"]);
  assert.deepEqual(answer(new DiscordTimeoutError("/guilds/1/channels", 10_000)).slice(0, 2), [503, "discord_unavailable"]);
  assert.deepEqual(answer(new TypeError("fetch failed")), [503, "discord_unavailable", "Couldn't reach Discord; try again"]);
});

test("a refused request's error names the fields Discord refused, bounded", () => {
  // The shared app's bot command: which subcommand's which option, not "Invalid Form Body" alone.
  const body = { code: 50035, message: "Invalid Form Body", errors: { options: { 3: { options: { 0: { description: { _errors: [{ code: "BASE_TYPE_BAD_LENGTH", message: "Must be between 1 and 100 in length." }] } } } }, 7: { name: { _errors: [{ code: "STRING_TYPE_REGEX", message: "String value did not match validation regex." }] } } } } };
  assert.equal(fieldErrors(body), "options[3].options[0].description: Must be between 1 and 100 in length.; options[7].name: String value did not match validation regex.");
  assert.equal(new DiscordApiError("PATCH", "PATCH /applications/:id/guilds/1/commands/:id", 400, body).message,
    "Discord PATCH PATCH /applications/:id/guilds/1/commands/:id failed: 400 (50035) Invalid Form Body (options[3].options[0].description: Must be between 1 and 100 in length.; options[7].name: String value did not match validation regex.)");
  assert.equal(refused.message, "Discord PUT /applications/1/commands failed: 400 (50035) Invalid Form Body ([0].name: Must be 32 or fewer in length.)");
  // An error on the body itself, a code without a message, and the same message twice.
  assert.equal(fieldErrors({ errors: { _errors: [{ code: "APPLICATION_COMMAND_TOO_LARGE", message: "Command exceeds maximum size (8000)" }] } }), "body: Command exceeds maximum size (8000)");
  assert.equal(fieldErrors({ errors: { name: { _errors: [{ code: "BASE_TYPE_REQUIRED" }, { code: "BASE_TYPE_REQUIRED" }] } } }), "name: BASE_TYPE_REQUIRED");
  // No tree, or nothing in it: the message is as it was.
  for (const none of [null, "text", {}, { errors: null }, { errors: {} }, { errors: { name: { _errors: [] } } }]) assert.equal(fieldErrors(none), "");
  assert.equal(new DiscordApiError("GET", "/x", 403, { code: 50013, message: "Missing Permissions" }).message, "Discord GET /x failed: 403 (50013) Missing Permissions");
  // Five fields, each cut at 160 characters, the whole at 600: Discord's answer never floods an error or a log line.
  const many = fieldErrors({ errors: Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`field${i}`, { _errors: [{ message: "x".repeat(300) }] }])) });
  assert.ok(many.length <= 600, `${many.length} characters`);
  assert.match(many, /^field0: x{152}; field1: /);
  assert.equal(fieldErrors({ errors: Object.fromEntries(Array.from({ length: 7 }, (_, i) => [`f${i}`, { _errors: [{ message: "bad" }] }])) }), "f0: bad; f1: bad; f2: bad; f3: bad; f4: bad; and 2 more");
});
