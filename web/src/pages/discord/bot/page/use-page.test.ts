import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageDataRequest, PageDataResult } from "@/api/pages";
import { ApiError } from "@/api/types";

vi.mock("@/api", () => ({ api: { botPageData: vi.fn() } }));
import { api } from "@/api";
import { fetchPageData, pageDataRetry, pageDataRetryDelay } from "./use-page";

/**
 * A page's data after "Too many updates" (use-page.ts): a real QueryClient fetching one of a page's fetches with the
 * page's own retry and delay, on fake timers, so the wait is measured, not slept.
 */

const botPageData = vi.mocked(api.botPageData);
const REQUEST: PageDataRequest = { guild: "100000000000000001", preview: false, version: 1, fetches: [{ name: "moderation_cases", args: { page: 2 } }] };
const tooMany = (retryAfterMs?: number): PageDataResult[] => [{ ok: false, error: { status: 429, code: "page_rate_limited", message: "Too many updates; try again shortly", ...(retryAfterMs === undefined ? {} : { retryAfterMs }) } }];
const value = (rows: unknown): PageDataResult[] => [{ ok: true, value: rows }];
/** The data query as useData asks it, but alone: the same fetch, retry and delay. */
const ask = (client: QueryClient) => client.fetchQuery({ queryKey: ["page-data", "t"], queryFn: () => fetchPageData("bot_mochi", REQUEST), retry: pageDataRetry, retryDelay: pageDataRetryDelay });
/** What the server's error became, as the page reads it. */
const failure = (error: unknown) => (error as { error?: { status: number; code: string } }).error ?? error;

describe("a page's data after too many updates", () => {
  let client: QueryClient;
  beforeEach(() => {
    vi.useFakeTimers();
    botPageData.mockReset();
    client = new QueryClient();
  });
  afterEach(() => {
    client.clear();
    vi.useRealTimers();
  });

  it("waits as long as the server says, then asks once more, and shows that answer", async () => {
    botPageData.mockResolvedValueOnce(tooMany(3000)).mockResolvedValueOnce(value({ rows: ["case 1230"], total: 1240 }));
    const answer = ask(client);
    await vi.advanceTimersByTimeAsync(0);
    expect(botPageData).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2999);
    expect(botPageData).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(botPageData).toHaveBeenCalledTimes(2);
    await expect(answer).resolves.toEqual({ rows: ["case 1230"], total: 1240 });
    // The same fetch, with the same args, both times.
    expect(botPageData.mock.calls[1]).toEqual(botPageData.mock.calls[0]);
  });

  it("waits the same when the whole request was answered 429 (its Retry-After is in seconds)", async () => {
    botPageData.mockRejectedValueOnce(new ApiError(429, "page_rate_limited", "Too many updates; try again shortly", 2)).mockResolvedValueOnce(value(7));
    const answer = ask(client);
    await vi.advanceTimersByTimeAsync(1999);
    expect(botPageData).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(botPageData).toHaveBeenCalledTimes(2);
    await expect(answer).resolves.toBe(7);
  });

  it("429 twice: the error, after two calls and no third", async () => {
    botPageData.mockResolvedValue(tooMany(1000));
    const settled = ask(client).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1000);
    expect(botPageData).toHaveBeenCalledTimes(2);
    expect(failure(await settled)).toMatchObject({ status: 429, code: "page_rate_limited" });
    await vi.advanceTimersByTimeAsync(120_000);
    expect(botPageData).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a crash in the bot's code (500)", [{ ok: false, error: { status: 500, code: "handler_error", message: "Error in data" } }] as PageDataResult[], { status: 500, code: "handler_error" }],
    ["the bot's own no (refused, 400)", [{ ok: false, error: { status: 400, code: "refused", message: "That case isn't in this server's records." } }] as PageDataResult[], { status: 400, code: "refused" }],
    ["no answer for the fetch", [] as PageDataResult[], { status: 500, code: "no_result" }],
  ])("%s is not asked again", async (_name, answer, expected) => {
    botPageData.mockResolvedValue(answer);
    const settled = ask(client).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    expect(failure(await settled)).toMatchObject(expected);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(botPageData).toHaveBeenCalledTimes(1);
  });

  it("a whole request that failed (500) is not asked again either", async () => {
    botPageData.mockRejectedValue(new ApiError(500, "internal", "Something went wrong. Try again."));
    const settled = ask(client).then(() => null, (error: unknown) => error);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(botPageData).toHaveBeenCalledTimes(1);
    expect(await settled).toBeInstanceOf(ApiError);
  });
});

describe("how long a 429 waits", () => {
  it("as long as the server says, a second when it doesn't say, and never more than a minute", () => {
    expect(pageDataRetryDelay(0, new ApiError(429, "page_rate_limited", "", 5))).toBe(5000);
    expect(pageDataRetryDelay(0, new ApiError(429, "page_rate_limited", ""))).toBe(1000);
    expect(pageDataRetryDelay(0, new ApiError(429, "page_rate_limited", "", 600))).toBe(60_000);
  });
  it("only a 429, and only once", () => {
    expect(pageDataRetry(0, new ApiError(429, "page_rate_limited", ""))).toBe(true);
    expect(pageDataRetry(1, new ApiError(429, "page_rate_limited", ""))).toBe(false);
    expect(pageDataRetry(0, new ApiError(503, "page_unavailable", "", 5))).toBe(false);
    expect(pageDataRetry(0, new ApiError(409, "version_changed", ""))).toBe(false);
  });
});
