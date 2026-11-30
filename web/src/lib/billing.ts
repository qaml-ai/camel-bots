/**
 * Native Stripe Web Checkout & Customer Portal client helper for the web app (`bots.camelai.com`).
 *
 * Discord Developer Policy: Stripe checkout is strictly for the standalone web app and NEVER runs inside
 * Discord Embedded Activities, Discord DMs, or slash commands (those keep Discord native Premium Buttons).
 */
import { useQuery } from "@tanstack/react-query";
import { z } from "zod";
import { translate } from "@/i18n";
import { apiAuth, apiPath, apiUnauthorized } from "@/api/runtime";
import { ApiError } from "@/api/types";
import { PAYWALL_TRIGGERS } from "@shared/paywall";

export const BILLING_PRODUCTS = ["pack500", "pack1000", "pack2500", "plan", "pro"] as const;
export type BillingProduct = (typeof BILLING_PRODUCTS)[number];

export const BILLING_TRIGGERS = [...PAYWALL_TRIGGERS, "upgrade", "credits"] as const;
export type BillingTrigger = (typeof BILLING_TRIGGERS)[number];

const SESSION_ID_RE = /^cs_(?:test_|live_)?[A-Za-z0-9_]{8,120}$/;

const billingConfigSchema = z.object({
  enabled: z.boolean(),
  products: z.array(z.enum(BILLING_PRODUCTS)),
  hasPortal: z.boolean(),
  subscriptionProvider: z.enum(["discord", "stripe"]).nullable(),
});
export type BillingConfig = z.infer<typeof billingConfigSchema>;

const checkoutStartSchema = z.object({
  url: z.string(),
  sessionId: z.string(),
});
export type CheckoutStartResult = z.infer<typeof checkoutStartSchema>;

const billingPortalSchema = z.object({
  url: z.string(),
});
export type BillingPortalResult = z.infer<typeof billingPortalSchema>;

const checkoutConfirmSchema = z.object({
  status: z.enum(["paid", "pending", "open", "expired"]),
  product: z.enum(BILLING_PRODUCTS).nullable(),
  credits: z.number().int().nullable(),
  paymentMethod: z.string().nullable(),
  balance: z.number().int().nullable(),
});
export type CheckoutConfirmResult = z.infer<typeof checkoutConfirmSchema>;

export type CheckoutReturnParams =
  | { state: "ok"; sessionId: string }
  | { state: "canceled" }
  | null;

export type CheckoutReturnOutcome =
  | { state: "confirmed"; result: CheckoutConfirmResult }
  | { state: "canceled" }
  | null;

const DISABLED_CONFIG: BillingConfig = {
  enabled: false,
  products: [],
  hasPortal: false,
  subscriptionProvider: null,
};

/**
 * True when running inside a Discord Embedded Activity (where Stripe web checkout links must never be shown
 * or launched — Discord Premium Buttons handle in-Discord purchases).
 */
export function isDiscordActivityContext(): boolean {
  if (apiPath("/api/billing/config").startsWith("/activity/")) return true;
  if (apiAuth().credentials === "omit") return true;
  if (typeof window !== "undefined" && /(?:^|\.)discordsays\.com$/i.test(window.location.hostname)) return true;
  return false;
}

/** Validates that a checkout/portal redirect URL returned by the backend is an HTTPS URL. */
function assertSafeExternalBillingUrl(rawUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ApiError(502, "bad_billing_url", translate("Could not start checkout right now. Try again."));
  }
  if (parsed.protocol !== "https:") {
    throw new ApiError(502, "bad_billing_url", translate("Could not start checkout right now. Try again."));
  }
  return parsed.toString();
}

/** Normalizes an optional relative return path so open redirects are never sent to the server. */
function normalizeReturnPath(returnPath?: string): string | undefined {
  if (!returnPath) return undefined;
  const trimmed = returnPath.trim();
  if (!trimmed.startsWith("/") || trimmed.startsWith("//") || /[\r\n\\]/.test(trimmed)) return undefined;
  return trimmed;
}

async function billingRequest<T extends z.ZodType>(
  schema: T,
  method: "GET" | "POST",
  path: string,
  options: { body?: unknown; signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<z.infer<T>> {
  const auth = apiAuth();
  const headers: Record<string, string> = { ...auth.headers };
  if (method !== "GET") headers["X-Requested-With"] = "fetch";
  if (options.body !== undefined) headers["Content-Type"] = "application/json";
  const fetchFn = options.fetch ?? globalThis.fetch;
  const response = await fetchFn(apiPath(path), {
    method,
    headers,
    credentials: auth.credentials,
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
    signal: options.signal,
  });
  if (!response.ok) {
    if (response.status === 401) apiUnauthorized();
    const payload = (await response.json().catch(() => ({}))) as {
      error?: string | { code?: string; message?: string; retryAfter?: number };
    };
    const err = typeof payload.error === "object" && payload.error ? payload.error : { message: payload.error };
    const retryAfter = typeof err.retryAfter === "number" ? err.retryAfter : Number(response.headers.get("retry-after")) || undefined;
    throw new ApiError(
      response.status,
      err.code ?? `http_${response.status}`,
      err.message ? translate(err.message) : translate("Something went wrong. Try again."),
      retryAfter,
    );
  }
  return schema.parse(await response.json());
}

/**
 * Fetches whether native Stripe web checkout is enabled for the current user, which products are available,
 * and whether they have a Stripe Customer Portal account. Fails closed to disabled inside Discord Activities
 * or on older servers without `/api/billing/config`.
 */
export async function getBillingConfig(
  options: { signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<BillingConfig> {
  if (isDiscordActivityContext()) return { ...DISABLED_CONFIG };
  try {
    return await billingRequest(billingConfigSchema, "GET", "/api/billing/config", options);
  } catch (error) {
    if (error instanceof ApiError && (error.status === 404 || error.status === 503)) {
      return { ...DISABLED_CONFIG };
    }
    throw error;
  }
}

/** Preview override in mock mode (`?mockStripe=1`) so Stripe UI and Customer Portal states can be inspected cleanly. */
function mockBillingPreview(): BillingConfig | null {
  if (typeof window === "undefined") return null;
  const params = new URLSearchParams(window.location.search);
  if (!params.has("mock") && import.meta.env.VITE_API !== "mock") return null;
  if (params.get("mockStripe") === "1") {
    const mockCredits = params.get("mockCredits");
    const hasSub = mockCredits === "plan" || mockCredits === "pro";
    return {
      enabled: true,
      products: [...BILLING_PRODUCTS],
      hasPortal: hasSub,
      subscriptionProvider: hasSub ? "stripe" : null,
    };
  }
  return { ...DISABLED_CONFIG };
}

/**
 * Cached React Query hook returning whether native Stripe checkout is active for the current user.
 * Always fails closed inside Discord Embedded Activities and returns disabled in default mock mode
 * (unless `?mockStripe=1` is passed for visual preview).
 */
export function useBillingConfig(enabled = true): BillingConfig {
  const mockPreview = mockBillingPreview();
  const live = enabled && mockPreview === null && !isDiscordActivityContext();
  const query = useQuery({
    queryKey: ["billing-config"],
    queryFn: ({ signal }) => getBillingConfig({ signal }),
    enabled: live,
    staleTime: 60_000,
    retry: false,
  });
  return mockPreview ?? query.data ?? DISABLED_CONFIG;
}

/**
 * Starts a hosted Stripe Checkout session (Cards, Apple Pay, Google Pay, Link, USDC Crypto via Dynamic Payment Methods).
 * By default navigates the browser to `result.url`; pass `redirect: false` to inspect the URL before navigating.
 */
export async function startStripeCheckout(input: {
  product: BillingProduct;
  trigger?: BillingTrigger;
  returnPath?: string;
  redirect?: boolean;
  navigate?: (url: string) => void;
  signal?: AbortSignal;
  fetch?: typeof fetch;
}): Promise<CheckoutStartResult> {
  if (isDiscordActivityContext()) {
    throw new ApiError(403, "activity_not_allowed", translate("Web checkout isn't available inside Discord Activities. Use Discord checkout instead."));
  }
  const returnPath = normalizeReturnPath(input.returnPath);
  const result = await billingRequest(checkoutStartSchema, "POST", "/api/billing/checkout", {
    body: {
      product: input.product,
      ...(input.trigger ? { trigger: input.trigger } : {}),
      ...(returnPath ? { returnPath } : {}),
    },
    signal: input.signal,
    fetch: input.fetch,
  });
  const url = assertSafeExternalBillingUrl(result.url);
  if (input.redirect !== false) {
    if (input.navigate) input.navigate(url);
    else if (typeof window !== "undefined") window.location.assign(url);
  }
  return { ...result, url };
}

/**
 * Opens the hosted Stripe Customer Portal for managing subscriptions (Plus <-> Pro switching, cancellation,
 * payment methods, invoices). Works even if new Stripe checkouts are turned off.
 */
export async function openBillingPortal(input: {
  returnPath?: string;
  redirect?: boolean;
  navigate?: (url: string) => void;
  signal?: AbortSignal;
  fetch?: typeof fetch;
} = {}): Promise<BillingPortalResult> {
  if (isDiscordActivityContext()) {
    throw new ApiError(403, "activity_not_allowed", translate("Manage your billing from bots.camelai.com in a web browser."));
  }
  const returnPath = normalizeReturnPath(input.returnPath);
  const result = await billingRequest(billingPortalSchema, "POST", "/api/billing/portal", {
    body: returnPath ? { returnPath } : {},
    signal: input.signal,
    fetch: input.fetch,
  });
  const url = assertSafeExternalBillingUrl(result.url);
  if (input.redirect !== false) {
    if (input.navigate) input.navigate(url);
    else if (typeof window !== "undefined") window.location.assign(url);
  }
  return { url };
}

/** Confirms a returned Stripe Checkout session (`?checkout=ok&session_id=...`) and fulfills it idempotently. */
export async function confirmCheckoutSession(
  sessionId: string,
  options: { signal?: AbortSignal; fetch?: typeof fetch } = {},
): Promise<CheckoutConfirmResult> {
  if (!SESSION_ID_RE.test(sessionId)) {
    throw new ApiError(400, "invalid_session_id", translate("That checkout link isn't valid."));
  }
  return billingRequest(
    checkoutConfirmSchema,
    "GET",
    `/api/billing/checkout/${encodeURIComponent(sessionId)}`,
    options,
  );
}

/** Parses `?checkout=ok&session_id=...` or `?checkout=canceled` from a URL query string. */
export function parseCheckoutReturn(search?: string): CheckoutReturnParams {
  const raw = search ?? (typeof window !== "undefined" ? window.location.search : "");
  if (!raw) return null;
  const params = new URLSearchParams(raw);
  const state = params.get("checkout");
  if (state === "canceled") return { state: "canceled" };
  if (state === "ok") {
    const sessionId = params.get("session_id")?.trim() ?? "";
    if (SESSION_ID_RE.test(sessionId)) return { state: "ok", sessionId };
  }
  return null;
}

/** Removes `checkout` and `session_id` query parameters from the current browser URL without reloading. */
export function stripCheckoutReturnParams(): void {
  if (typeof window === "undefined" || !window.history?.replaceState) return;
  const url = new URL(window.location.href);
  if (!url.searchParams.has("checkout") && !url.searchParams.has("session_id")) return;
  url.searchParams.delete("checkout");
  url.searchParams.delete("session_id");
  const next = `${url.pathname}${url.search}${url.hash}`;
  window.history.replaceState(window.history.state, "", next);
}

/**
 * Handles a Stripe Checkout return URL in one call: parses `?checkout=ok&session_id=...` or
 * `?checkout=canceled`, cleans the query params from the URL, and confirms paid sessions with the server.
 */
export async function handleCheckoutReturn(options: {
  search?: string;
  stripParams?: boolean;
  signal?: AbortSignal;
  fetch?: typeof fetch;
} = {}): Promise<CheckoutReturnOutcome> {
  const parsed = parseCheckoutReturn(options.search);
  if (!parsed) return null;
  if (options.stripParams !== false) stripCheckoutReturnParams();
  if (parsed.state === "canceled") return { state: "canceled" };
  const result = await confirmCheckoutSession(parsed.sessionId, {
    signal: options.signal,
    fetch: options.fetch,
  });
  return { state: "confirmed", result };
}

/** Concise, plain-language status copy for checkout return banners. */
export function checkoutStatusMessage(result: CheckoutConfirmResult): string {
  if (result.status === "paid") {
    if (result.product === "plan" || result.product === "pro") {
      return translate("{plan} is active. Your monthly credits are ready.", { plan: result.product === "plan" ? "camelBot Plus" : "camelBot Pro" });
    }
    if (result.credits && result.credits > 0) {
      const locale = globalThis.document?.documentElement.lang || "en";
      return translate("{credits} credits added to your account.", { credits: result.credits.toLocaleString(locale) });
    }
    return translate("Payment received. Your credits are ready.");
  }
  if (result.status === "pending") {
    return translate("Payment is still confirming. Your credits will show up automatically as soon as it settles.");
  }
  if (result.status === "expired") {
    return translate("That checkout session expired before payment finished.");
  }
  return translate("Checkout wasn't completed yet.");
}

/** Concise user-facing message for billing errors (`409 already_subscribed`, `404 no_billing_account`, etc.). */
export function billingErrorMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code === "already_subscribed") {
      return error.message ? translate(error.message) : translate("You already have an active subscription.");
    }
    if (error.code === "no_billing_account") {
      return translate("You don't have a web billing account yet.");
    }
    if (error.code === "billing_off" || error.code === "billing_unavailable") {
      return translate("Web checkout isn't available right now. You can still buy credits in Discord.");
    }
    if (error.message) return translate(error.message);
  }
  return translate("Something went wrong starting checkout. Try again.");
}
