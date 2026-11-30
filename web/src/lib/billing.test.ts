import { afterEach, describe, expect, it, vi } from "vitest";
import { configureApi } from "@/api/runtime";
import { ApiError } from "@/api/types";
import {
  billingErrorMessage,
  checkoutStatusMessage,
  confirmCheckoutSession,
  getBillingConfig,
  handleCheckoutReturn,
  isDiscordActivityContext,
  openBillingPortal,
  parseCheckoutReturn,
  startStripeCheckout,
} from "./billing";

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => {
  configureApi({ base: "", bearer: null, imageKey: null, onUnauthorized: null });
});

describe("web billing helper (Stripe Checkout + Customer Portal)", () => {
  it("parses checkout return query params and rejects malformed session ids", () => {
    expect(parseCheckoutReturn("?checkout=ok&session_id=cs_test_1234567890")).toEqual({
      state: "ok",
      sessionId: "cs_test_1234567890",
    });
    expect(parseCheckoutReturn("?foo=1&checkout=canceled")).toEqual({ state: "canceled" });
    expect(parseCheckoutReturn("?checkout=ok&session_id=not_a_stripe_session")).toBeNull();
    expect(parseCheckoutReturn("?foo=bar")).toBeNull();
    expect(parseCheckoutReturn("")).toBeNull();
  });

  it("blocks web checkout inside Discord Embedded Activities", async () => {
    configureApi({ base: "/activity", bearer: "tok_123" });
    expect(isDiscordActivityContext()).toBe(true);
    const fetchSpy = vi.fn();
    expect(await getBillingConfig({ fetch: fetchSpy })).toEqual({
      enabled: false,
      products: [],
      hasPortal: false,
      subscriptionProvider: null,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(startStripeCheckout({ product: "pack500", fetch: fetchSpy })).rejects.toMatchObject({
      status: 403,
      code: "activity_not_allowed",
    });
    await expect(openBillingPortal({ fetch: fetchSpy })).rejects.toMatchObject({
      status: 403,
      code: "activity_not_allowed",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("starts Stripe Checkout with CSRF header and validates redirect URL", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetchMock: typeof fetch = async (input, init) => {
      calls.push({ url: String(input), init });
      return jsonResponse({ url: "https://checkout.stripe.com/c/pay/cs_test_abcdefgh1234", sessionId: "cs_test_abcdefgh1234" });
    };
    const navigated: string[] = [];
    const result = await startStripeCheckout({
      product: "plan",
      trigger: "menu",
      returnPath: "/credits",
      navigate: (url) => navigated.push(url),
      fetch: fetchMock,
    });
    expect(result).toEqual({
      url: "https://checkout.stripe.com/c/pay/cs_test_abcdefgh1234",
      sessionId: "cs_test_abcdefgh1234",
    });
    expect(navigated).toEqual(["https://checkout.stripe.com/c/pay/cs_test_abcdefgh1234"]);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/billing/checkout");
    expect((calls[0]!.init?.headers as Record<string, string>)["X-Requested-With"]).toBe("fetch");
    expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({
      product: "plan",
      trigger: "menu",
      returnPath: "/credits",
    });
  });

  it("strips unsafe returnPath values and rejects non-https redirect urls", async () => {
    let sentBody: Record<string, unknown> = {};
    const fetchBadUrl: typeof fetch = async (_input, init) => {
      sentBody = JSON.parse(String(init?.body));
      return jsonResponse({ url: "javascript:alert(1)", sessionId: "cs_test_abcdefgh1234" });
    };
    await expect(
      startStripeCheckout({
        product: "pack500",
        returnPath: "//evil.example/phish",
        redirect: false,
        fetch: fetchBadUrl,
      }),
    ).rejects.toMatchObject({ code: "bad_billing_url" });
    expect(sentBody).toEqual({ product: "pack500" });
  });

  it("opens Customer Portal and surfaces 409/404 errors cleanly", async () => {
    const navigated: string[] = [];
    const portalResult = await openBillingPortal({
      returnPath: "/credits",
      navigate: (url) => navigated.push(url),
      fetch: async () => jsonResponse({ url: "https://billing.stripe.com/p/session/bps_123" }),
    });
    expect(portalResult.url).toBe("https://billing.stripe.com/p/session/bps_123");
    expect(navigated).toEqual(["https://billing.stripe.com/p/session/bps_123"]);

    await expect(
      startStripeCheckout({
        product: "plan",
        redirect: false,
        fetch: async () => jsonResponse({ error: { code: "already_subscribed", message: "Manage your Discord subscription first." } }, 409),
      }),
    ).rejects.toMatchObject({ status: 409, code: "already_subscribed" });
  });

  it("confirms returned checkout sessions and formats plain status/error copy", async () => {
    const outcome = await handleCheckoutReturn({
      search: "?checkout=ok&session_id=cs_test_1234567890",
      stripParams: false,
      fetch: async () =>
        jsonResponse({
          status: "paid",
          product: "pack1000",
          credits: 1050,
          paymentMethod: "crypto",
          balance: 1050,
        }),
    });
    expect(outcome).toEqual({
      state: "confirmed",
      result: {
        status: "paid",
        product: "pack1000",
        credits: 1050,
        paymentMethod: "crypto",
        balance: 1050,
      },
    });
    expect(checkoutStatusMessage(outcome!.state === "confirmed" ? outcome!.result : (null as never))).toBe(
      "1,050 credits added to your account.",
    );
    expect(
      checkoutStatusMessage({ status: "paid", product: "pro", credits: 2200, paymentMethod: "card", balance: 2200 }),
    ).toBe("camelBot Pro is active. Your monthly credits are ready.");
    expect(
      checkoutStatusMessage({ status: "pending", product: "pack500", credits: 500, paymentMethod: "crypto", balance: 0 }),
    ).toContain("confirming");
    expect(checkoutStatusMessage({ status: "paid", product: "plan", credits: 1000, paymentMethod: "card", balance: 1000 })).toBe("camelBot Plus is active. Your monthly credits are ready.");
    expect(billingErrorMessage(new ApiError(409, "already_subscribed", ""))).toBe("You already have an active subscription.");
    expect(billingErrorMessage(new ApiError(404, "billing_off", "Off"))).toContain("Discord");

    await expect(confirmCheckoutSession("bad_id")).rejects.toMatchObject({ status: 400, code: "invalid_session_id" });
  });
});
