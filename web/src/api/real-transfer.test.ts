import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ApiError } from "./types";

vi.mock("@/lib/bot-journey", () => ({ flushBotJourney: async () => {} }));
vi.mock("@/i18n/preference-save", () => ({ waitForLanguageSave: async () => {} }));
vi.mock("./builder-chat", () => ({ builderChat: () => ({}) }));

const { realApi } = await import("./real");

/**
 * Transfers of ownership through the real client (src/api/bot-transfers.ts): what each call sends, and a refusal's
 * counts kept on the error, so an accept refused for a limit says it at once with the editor's own numbers.
 */
let calls: Array<{ url: string; method: string; body: unknown }> = [];
let answer: { status: number; body: unknown } = { status: 200, body: {} };
beforeEach(() => {
  calls = [];
  answer = { status: 200, body: {} };
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, method: init.method ?? "GET", body: init.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(answer.status === 204 ? null : JSON.stringify(answer.body), { status: answer.status });
  });
});
afterEach(() => vi.unstubAllGlobals());

it("checks one editor, sends with their username, and answers by the transfer's id", async () => {
  answer = { status: 200, body: { problems: ["not_on_app_team", { code: "name_taken" }] } };
  expect(await realApi.transferCheck("bot_1", "200000000000000002")).toEqual([{ code: "not_on_app_team" }, { code: "name_taken" }]);
  answer = { status: 204, body: null };
  await realApi.declineTransfer("bot_1", "tr_1");
  await realApi.cancelTransfer("bot_1");
  expect(calls.map(({ url, method, body }) => [method, url, body])).toEqual([
    ["GET", "/api/bots/bot_1/transfer/check?to=200000000000000002", undefined],
    ["POST", "/api/bots/bot_1/transfer/decline", { id: "tr_1" }],
    ["DELETE", "/api/bots/bot_1/transfer", undefined],
  ]);
});

it("keeps an accept's refusal counts (and scope) on the error", async () => {
  answer = { status: 409, body: { error: { code: "over_feeds", message: "Too many feeds", count: 59, limit: 50, adds: 12, scope: "others" } } };
  const error = await realApi.acceptTransfer("bot_1", "tr_1").catch((caught: unknown) => caught);
  expect(error).toBeInstanceOf(ApiError);
  expect(error).toMatchObject({ status: 409, code: "over_feeds", message: "Too many feeds", extra: { count: 59, limit: 50, adds: 12, scope: "others" } });
});

it("says a 503 calmly as it is, and an error with no counts has none", async () => {
  answer = { status: 503, body: { error: { code: "transfers_unavailable", message: "Transfers aren't available right now." } } };
  const error = await realApi.sendTransfer("bot_1", "200000000000000002", "sam_rolls").catch((caught: unknown) => caught);
  expect(error).toMatchObject({ status: 503, code: "transfers_unavailable" });
  expect((error as ApiError).extra).toBeUndefined();
});
