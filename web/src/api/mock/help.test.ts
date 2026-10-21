import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, emailCodeSentSchema, helpSentSchema, type HelpRequest } from "../types";

// The mock reads the page's address and keeps what's sent in `window.mockHelp`; it saves to sessionStorage (off here).
vi.stubGlobal("window", { location: { search: "" } });
const { mockEmailOf, mockHelp, mockMe, mockMeResponse } = await import("./help");
const { load, seedState } = await import("./db");

const instant = async () => {};
function setup(search = "") {
  const state = seedState("seeded");
  const api = mockHelp(state, instant, () => mockMe(state), search);
  return { state, api, me: () => mockMe(state) };
}
const request = (patch: Partial<HelpRequest> = {}): HelpRequest => ({
  requestId: crypto.randomUUID(), topic: "bot_not_working", botId: "bot_mochi", blocking: "high", description: "mochi stopped answering", ...patch,
});
const failure = async (call: Promise<unknown>) => {
  try {
    await call;
  } catch (error) {
    expect(error).toBeInstanceOf(ApiError);
    const { status, code, message, retryAfter } = error as ApiError;
    return { status, code, message, retryAfter };
  }
  throw new Error("it didn't fail");
};

beforeEach(() => {
  vi.useRealTimers();
  delete (window as { mockHelp?: unknown }).mockHelp;
});

describe("the email on file", () => {
  it("is Discord's by default, or as ?mockEmail says, and /api/me answers it as the server does", () => {
    const state = seedState("seeded");
    expect(mockEmailOf(state, "")).toEqual({ address: "rowan@example.com", source: "discord" });
    expect(mockEmailOf(state, "?mockEmail=none")).toBeNull();
    // Kept: the next page without the parameter still has none.
    expect(mockEmailOf(state, "")).toBeNull();
    expect(mockEmailOf(state, "?mockEmail=added")).toEqual({ address: "pat@example.com", source: "added" });
    expect(mockMeResponse(state)).toMatchObject({ email: "pat@example.com", emailSource: "added" });
    expect(mockMe(state).email).toEqual({ address: "pat@example.com", source: "added" });
    expect(mockMeResponse(seedState("seeded"))).toMatchObject({ email: "rowan@example.com", emailSource: "discord" });
    state.email = null;
    expect(mockMeResponse(state)).toMatchObject({ email: null, emailSource: null });
    expect(mockMe(state).email).toBeNull();
  });
});

describe("the Terms", () => {
  /** The mock's state as the page's address seeds it. */
  const at = (search: string) => {
    window.location.search = search;
    try {
      return load();
    } finally {
      window.location.search = "";
    }
  };

  it("?mockTerms=ask asks someone who never agreed: no word of what changed", () => {
    const state = at("?mock=seeded&mockTerms=ask");
    expect(mockMeResponse(state)).toMatchObject({ termsAgreed: false, termsChanged: false });
    expect(mockMe(state)).toMatchObject({ termsAgreed: false, termsChanged: false });
  });

  it("?mockTerms=again asks someone who agreed to an earlier version, and says what changed until they agree", () => {
    const state = at("?mock=seeded&mockTerms=again");
    expect(mockMeResponse(state)).toMatchObject({ termsAgreed: false, termsChanged: true });
    expect(mockMe(state)).toMatchObject({ termsAgreed: false, termsChanged: true });
    state.termsAgreed = true;
    expect(mockMe(state)).toMatchObject({ termsAgreed: true, termsChanged: false });
  });

  it("agreed by default", () => {
    expect(mockMe(seedState("seeded"))).toMatchObject({ termsAgreed: true, termsChanged: false });
  });
});

describe("adding an email with a code", () => {
  it("sends a code, confirms 123456, and the address is theirs (added)", async () => {
    const { api, me } = setup("?mockEmail=none");
    expect(me().email).toBeNull();
    expect(emailCodeSentSchema.parse(await api.requestEmailCode(" pat@example.com "))).toEqual({ address: "pat@example.com", expiresInSeconds: 900, resendInSeconds: 60 });
    const confirmed = await api.confirmEmailCode("123456");
    expect(confirmed.email).toEqual({ address: "pat@example.com", source: "added" });
    expect(me().email).toEqual({ address: "pat@example.com", source: "added" });
  });

  it("says a code is wrong, then locks it on the fifth wrong try", async () => {
    const { api } = setup();
    await api.requestEmailCode("pat@example.com");
    for (let i = 0; i < 4; i++) expect(await failure(api.confirmEmailCode("111111"))).toMatchObject({ status: 400, code: "code_wrong", message: "That code isn't right." });
    expect(await failure(api.confirmEmailCode("111111"))).toMatchObject({ status: 410, code: "code_locked", message: "Too many wrong tries. Send a new code." });
    // Locked: even the right one is gone.
    expect(await failure(api.confirmEmailCode("123456"))).toMatchObject({ status: 410, code: "code_expired" });
  });

  it("has 000000 expired, and none pending is expired too", async () => {
    const { api } = setup();
    expect(await failure(api.confirmEmailCode("123456"))).toMatchObject({ status: 410, code: "code_expired", message: "That code expired. Send a new code." });
    await api.requestEmailCode("pat@example.com");
    expect(await failure(api.confirmEmailCode("000000"))).toMatchObject({ status: 410, code: "code_expired" });
  });

  it("waits a minute before another code to the same address, saying how long, and not for another address", async () => {
    vi.useFakeTimers({ now: 1_000_000 });
    const { api } = setup();
    await api.requestEmailCode("pat@example.com");
    vi.setSystemTime(1_000_000 + 18_000);
    expect(await failure(api.requestEmailCode("PAT@example.com"))).toEqual({ status: 429, code: "code_cooldown", message: "You can ask for another code in 42 s.", retryAfter: 42 });
    await api.requestEmailCode("sam@example.com");
    vi.setSystemTime(1_000_000 + 60_000);
    await api.requestEmailCode("pat@example.com");
  });

  it("can't send to bounce@ (a 502), has had too many for limit@example.com (a 429), and won't take a bad address", async () => {
    const { api } = setup();
    expect(await failure(api.requestEmailCode("bounce@example.com"))).toMatchObject({ status: 502, code: "email_send_failed", message: "We couldn't send the code. Try again in a moment." });
    expect(await failure(api.requestEmailCode("limit@example.com"))).toMatchObject({ status: 429, code: "code_limit", retryAfter: 2_520 });
    expect(await failure(api.requestEmailCode("pat@"))).toMatchObject({ status: 400, code: "invalid_request" });
  });
});

describe("sending a help request", () => {
  it("with an email: the reply goes there; HR-7KQ2 first, then others; the same requestId again is that request", async () => {
    const { api } = setup();
    const first = request();
    expect(helpSentSchema.parse(await api.sendHelp(first))).toEqual({ id: "HR-7KQ2", replyEmail: "rowan@example.com", created: true });
    expect(await api.sendHelp(first)).toEqual({ id: "HR-7KQ2", replyEmail: "rowan@example.com", created: false });
    const second = await api.sendHelp(request());
    expect(second.id).toMatch(/^HR-[23456789ABCDEFGHJKMNPQRSTVWXYZ]{4}$/);
    expect(second.id).not.toBe("HR-7KQ2");
    expect((window as { mockHelp?: HelpRequest[] }).mockHelp?.map((sent) => sent.requestId)).toEqual([first.requestId, first.requestId, expect.any(String)]);
  });

  it("without an email: no reply email (the camel-builder chat), until one is added", async () => {
    const { api } = setup("?mockEmail=none");
    expect(await api.sendHelp(request())).toMatchObject({ id: "HR-7KQ2", replyEmail: null, created: true });
    await api.requestEmailCode("pat@example.com");
    await api.confirmEmailCode("123456");
    expect(await api.sendHelp(request())).toMatchObject({ replyEmail: "pat@example.com" });
  });

  it("fails the first send with ?mockHelp=fail (sent again, it goes), and every one with ?mockHelp=limited", async () => {
    const failing = setup("?mockHelp=fail").api;
    const once = request();
    expect(await failure(failing.sendHelp(once))).toMatchObject({ status: 500 });
    expect(await failing.sendHelp(once)).toMatchObject({ id: "HR-7KQ2", created: true });
    const limited = setup("?mockHelp=limited").api;
    expect(await failure(limited.sendHelp(request()))).toEqual({
      status: 429, code: "help_rate_limited", retryAfter: 2_280, message: "You've sent a lot of requests in the last hour. Try again in 38 min, or ask in the camelAI Discord.",
    });
  });

  it("refuses a requestId sent again with other words (409 request_changed), as the server does; ?mockHelp=changed the first", async () => {
    const { api } = setup();
    const first = request();
    await api.sendHelp(first);
    for (const patch of [{ description: "something else" }, { topic: "other" as const }, { botId: null }, { blocking: "low" as const }]) {
      expect(await failure(api.sendHelp({ ...first, ...patch }))).toMatchObject({ status: 409, code: "request_changed" });
    }
    // The same words, spaced differently, are the same request.
    expect(await api.sendHelp({ ...first, description: ` ${first.description} ` })).toMatchObject({ created: false });
    const changed = setup("?mockHelp=changed").api;
    expect(await failure(changed.sendHelp(request()))).toMatchObject({ status: 409, code: "request_changed" });
    expect(await changed.sendHelp(request())).toMatchObject({ id: "HR-7KQ2", created: true });
  });

  it("refuses an empty description, as the server does", async () => {
    const { api } = setup();
    expect(await failure(api.sendHelp(request({ description: "   " })))).toMatchObject({ status: 400, code: "invalid_request" });
  });
});
