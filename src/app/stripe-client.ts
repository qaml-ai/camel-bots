import { TIER_LIMITS } from "../shared/tiers.ts";

export const STRIPE_PRODUCTS = ["pack500", "pack1000", "pack2500", "plan", "pro"] as const;
export type StripeProduct = typeof STRIPE_PRODUCTS[number];
export const STRIPE_REQUIRED_PRODUCTS = ["pack500", "pack1000", "pack2500", "plan"] as const;
export const STRIPE_PRODUCT_OFFERS = {
  pack500: { credits: 500, priceCents: 499, mode: "payment", name: "500 credits" },
  pack1000: { credits: 1_050, priceCents: 999, mode: "payment", name: "1,050 credits" },
  pack2500: { credits: 2_650, priceCents: 2_499, mode: "payment", name: "2,650 credits" },
  plan: { credits: TIER_LIMITS.plus.monthlyCredits, priceCents: 999, mode: "subscription", tier: "plus", name: "camelBot Plus" },
  pro: { credits: TIER_LIMITS.pro.monthlyCredits, priceCents: 1_999, mode: "subscription", tier: "pro", name: "camelBot Pro" },
} as const;

export interface StripePrices {
  price: Readonly<Record<typeof STRIPE_REQUIRED_PRODUCTS[number], string> & { pro?: string }>;
  product: ReadonlyMap<string, StripeProduct>;
}

export function parseStripePrices(value: string | undefined): StripePrices | null {
  if (!value?.trim()) return null;
  const price: Partial<Record<StripeProduct, string>> = {};
  const product = new Map<string, StripeProduct>();
  for (const pair of value.split(",")) {
    const [name, id, ...extra] = pair.split(":").map(part => part.trim());
    const key = STRIPE_PRODUCTS.find(p => p === name);
    if (!key || extra.length || !/^price_[A-Za-z0-9_]+$/.test(id ?? "")) throw new Error("Invalid STRIPE_PRICES product:price_id pair");
    if (price[key] || product.has(id)) throw new Error("Duplicate product or price in STRIPE_PRICES");
    price[key] = id;
    product.set(id, key);
  }
  for (const key of STRIPE_REQUIRED_PRODUCTS) if (!price[key]) throw new Error(`STRIPE_PRICES is missing ${key}`);
  return { price: Object.freeze(price) as StripePrices["price"], product };
}

export async function verifyStripeWebhookSignature(rawBody: string | Uint8Array, signatureHeader: string | null | undefined,
  secret: string, options: { toleranceSeconds?: number; nowMs?: number } = {}): Promise<{ ok: true; timestamp: number } | { ok: false; reason: string }> {
  const fields = signatureHeader?.split(",").map(part => part.trim()) ?? [];
  const times = fields.filter(part => part.startsWith("t="));
  const t = times[0]?.slice(2) ?? "";
  const signatures = fields.filter(part => /^v1=[a-fA-F0-9]{64}$/.test(part));
  if (!secret || times.length !== 1 || !/^\d+$/.test(t) || !signatures.length) return { ok: false, reason: "Malformed signature" };
  const timestamp = Number(t);
  if (!(Math.abs(Math.floor((options.nowMs ?? Date.now()) / 1000) - timestamp) <= (options.toleranceSeconds ?? 300))) {
    return { ok: false, reason: "Timestamp outside tolerance" };
  }
  const utf8 = new TextEncoder();
  const body = typeof rawBody === "string" ? utf8.encode(rawBody) : rawBody;
  const prefix = utf8.encode(t + ".");
  const bytes = new Uint8Array(prefix.length + body.length);
  bytes.set(prefix);
  bytes.set(body, prefix.length);
  const key = await globalThis.crypto.subtle.importKey("raw", utf8.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const mac = new Uint8Array(await globalThis.crypto.subtle.sign("HMAC", key, bytes));
  let matched = 0;
  for (const sig of signatures) {
    let difference = 0;
    for (let i = 0; i < mac.length; i++) difference |= mac[i] ^ parseInt(sig.slice(3 + i * 2, 5 + i * 2), 16);
    matched |= Number(difference === 0);
  }
  return matched ? { ok: true, timestamp } : { ok: false, reason: "Signature mismatch" };
}

export function encodeStripeForm(params: Record<string, unknown>): string {
  const form = new URLSearchParams();
  function append(key: string, value: unknown) {
    if (value === undefined) return;
    if (value !== null && typeof value === "object") {
      for (const [child, item] of Object.entries(value)) append(`${key}[${child}]`, item);
    } else form.append(key, String(value ?? ""));
  }
  for (const [key, value] of Object.entries(params)) append(key, value);
  return form.toString();
}

export class StripeApiError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly type?: string;
  constructor(status: number, error?: { code?: string; type?: string; message?: string }) {
    super(error?.message ?? `Stripe returned HTTP ${status}`);
    this.name = "StripeApiError";
    this.status = status;
    this.code = error?.code;
    this.type = error?.type;
  }
}

// The subset of classic and Basil snapshot fields used here. Expanded references may also be bare IDs.
type Ref = string | StripeObject | null;
interface Details { subscription?: Ref; proration?: boolean; metadata?: Record<string, string> }
export interface StripeObject {
  id: string; object?: string; url?: string; metadata?: Record<string, string>; livemode?: boolean; created?: number;
  customer?: Ref; client_reference_id?: string; mode?: string; status?: string; payment_status?: string;
  amount?: number; amount_subtotal?: number; amount_total?: number; subtotal?: number; amount_paid?: number; amount_refunded?: number; refunded?: boolean;
  payment_intent?: Ref; charge?: Ref; latest_charge?: Ref; invoice?: Ref; latest_invoice?: Ref; subscription?: Ref; paid?: boolean;
  payment_method_details?: { type?: string; card?: { wallet?: { type?: string } | null } };
  failure_reason?: string | null; payment_method?: Ref; type?: string; card?: { wallet?: { type?: string } | null }; payment_method_types?: string[];
  balance_transaction?: string | { fee?: number } | null; charges?: { data: StripeObject[] };
  payments?: { data: { status?: string; payment?: { payment_intent?: Ref; charge?: Ref } }[] };
  ended_at?: number | null; canceled_at?: number | null; expires_at?: number;
  status_transitions?: { paid_at?: number | null }; pending_update?: { subscription_items?: StripeLine[] | null } | null;
  cancel_at_period_end?: boolean; cancel_at?: number | null; next_payment_attempt?: number | null; billing_reason?: string; paid_out_of_band?: boolean;
  subscription_details?: Details; parent?: { subscription_details?: Details; subscription_item_details?: Details };
  current_period_start?: number; current_period_end?: number; period_start?: number; period_end?: number;
  items?: { data: StripeLine[] }; lines?: { data: StripeLine[] }; line_items?: { data: StripeLine[] };
}
interface StripeLine {
  parent?: { subscription_item_details?: Details }; proration?: boolean; amount?: number;
  pricing?: { price_details?: { price?: Ref } }; price?: Ref; plan?: Ref;
  current_period_start?: number; current_period_end?: number; period?: { start?: number; end?: number };
}
export interface StripeEvent { id: string; type: string; created?: number; livemode?: boolean; data: { object: StripeObject } }

export const stripeId = (ref?: Ref) => typeof ref === "string" ? ref : ref?.id;
export const expanded = (ref?: Ref) => ref && typeof ref === "object" ? ref : undefined;

export class StripeClient {
  private readonly options: { secretKey: string; baseUrl?: string; fetch?: typeof fetch };
  constructor(options: StripeClient["options"]) { this.options = options; }

  private async request<T = StripeObject>(method: string, path: string, params: Record<string, unknown>, key?: string): Promise<T> {
    const base = (this.options.baseUrl ?? "https://api.stripe.com").replace(/(?:\/v1)?\/?$/, "");
    const url = new URL(`${base}/v1/${path}`);
    const form = encodeStripeForm(params);
    const headers = new Headers({ authorization: `Bearer ${this.options.secretKey}` });
    if (key) headers.set("Idempotency-Key", key);
    const query = method === "GET" || method === "DELETE";
    if (query) url.search = form;
    else headers.set("content-type", "application/x-www-form-urlencoded");
    const response = await (this.options.fetch ?? fetch)(url, { method, headers, redirect: "manual", body: query ? undefined : form });
    if (!response.ok) throw new StripeApiError(response.status, (await response.json().catch(() => ({})) as { error?: { message?: string } }).error);
    return await response.json() as T;
  }
  createCustomer(input: { email?: string | null; name?: string | null; metadata?: Record<string, string>; idempotencyKey?: string }) {
    return this.request("POST", "customers", { email: input.email ?? undefined, name: input.name ?? undefined, metadata: input.metadata }, input.idempotencyKey);
  }
  createCheckoutSession(input: { customer: string; priceId: string; mode: "payment" | "subscription"; successUrl: string; cancelUrl: string;
    owner: string; product: StripeProduct; trigger: string; idempotencyKey?: string }) {
    const metadata = { app: "camel-bots", owner: input.owner, product: input.product, trigger: input.trigger };
    return this.request("POST", "checkout/sessions", {
      customer: input.customer, mode: input.mode, line_items: [{ price: input.priceId, quantity: 1 }],
      success_url: input.successUrl, cancel_url: input.cancelUrl, automatic_tax: { enabled: true },
      customer_update: { address: "auto", name: "auto" }, allow_promotion_codes: false,
      client_reference_id: input.owner, metadata, [input.mode === "subscription" ? "subscription_data" : "payment_intent_data"]: { metadata },
    }, input.idempotencyKey);
  }
  getCheckoutSession(id: string, expand?: string[]) { return this.request("GET", `checkout/sessions/${encodeURIComponent(id)}`, { expand }); }
  expireCheckoutSession(id: string) { return this.request("POST", `checkout/sessions/${encodeURIComponent(id)}/expire`, {}); }
  cancelSubscription(id: string, input?: { idempotencyKey?: string }) {
    return this.request("DELETE", `subscriptions/${encodeURIComponent(id)}`, { prorate: false, invoice_now: false }, input?.idempotencyKey);
  }
  createRefund(input: { paymentIntent?: string; charge?: string; metadata?: Record<string, string>; idempotencyKey?: string }) {
    return this.request("POST", "refunds", { payment_intent: input.paymentIntent, charge: input.charge, metadata: input.metadata }, input.idempotencyKey);
  }
  createBillingPortalSession(input: { customer: string; returnUrl: string; configuration?: string }) {
    return this.request("POST", "billing_portal/sessions", {
      customer: input.customer,
      return_url: input.returnUrl,
      configuration: input.configuration,
    });
  }
  getSubscription(id: string) { return this.request("GET", `subscriptions/${encodeURIComponent(id)}`, {}); }
  getInvoice(id: string, expand?: string[]) { return this.request("GET", `invoices/${encodeURIComponent(id)}`, { expand }); }
  async invoiceForPaymentIntent(paymentIntent: string) {
    const page = await this.request<{ data: StripeObject[] }>("GET", "invoice_payments", {
      payment: { type: "payment_intent", payment_intent: paymentIntent }, status: "paid", limit: 1,
    });
    return stripeId(page.data[0]?.invoice);
  }
  getPaymentIntent(id: string, expand?: string[]) { return this.request("GET", `payment_intents/${encodeURIComponent(id)}`, { expand }); }
  getCharge(id: string, expand?: string[]) { return this.request("GET", `charges/${encodeURIComponent(id)}`, { expand }); }
  listEvents(query: { types?: readonly string[]; createdGte?: number; limit?: number; startingAfter?: string } = {}) {
    return this.request<{ data: StripeEvent[]; has_more: boolean }>("GET", "events", {
      types: query.types, created: { gte: query.createdGte }, limit: query.limit, starting_after: query.startingAfter,
    });
  }
}

export function extractInvoiceSubscriptionId(invoice: Partial<StripeObject>) {
  return stripeId(invoice.subscription) ?? stripeId(invoice.parent?.subscription_details?.subscription)
    ?? stripeId(invoice.lines?.data[0]?.parent?.subscription_item_details?.subscription);
}
export function extractSubscriptionPeriod(sub: Partial<StripeObject>) {
  const item = sub.items?.data[0];
  return { periodStart: sub.current_period_start ?? item?.current_period_start, periodEnd: sub.current_period_end ?? item?.current_period_end };
}
export function extractSubscriptionPriceIds(sub: Partial<StripeObject>): string[] {
  return (sub.items?.data ?? []).flatMap(item => {
    const id = stripeId(item.price) ?? stripeId(item.plan);
    return id ? [id] : [];
  });
}
export function extractSubscriptionPriceId(sub: Partial<StripeObject>) {
  return extractSubscriptionPriceIds(sub)[0];
}
export function extractInvoiceProductAndPeriod(invoice: Partial<StripeObject>, prices: StripePrices) {
  const matches = (invoice.lines?.data ?? []).flatMap(line => {
    const priceId = stripeId(line.pricing?.price_details?.price) ?? stripeId(line.price) ?? stripeId(line.plan);
    const product = priceId && prices.product.get(priceId);
    if (!priceId || (product !== "plan" && product !== "pro")) return [];
    const amount = line.amount ?? 0;
    const proration = line.parent?.subscription_item_details?.proration ?? line.proration;
    return [{ product, priceId, amount, proration, periodStart: line.period?.start, periodEnd: line.period?.end,
      rank: Math.sign(amount) * 2 + Number(!proration) }];
  });
  return matches.sort((a, b) => b.rank - a.rank)[0];
}
export function detectStripePaymentMethod(source?: Partial<StripeObject>): string | null {
  if (!source) return null;
  const intent = expanded(source.payment_intent);
  const charge = expanded(intent?.latest_charge) ?? expanded(source.latest_charge) ?? source.charges?.data[0] ?? expanded(source.charge);
  const details = source.payment_method_details ?? charge?.payment_method_details ?? intent?.payment_method_details ?? expanded(intent?.payment_method) ?? expanded(source.payment_method);
  return details?.card?.wallet?.type ?? details?.type ?? (source.payment_method_types?.length === 1 ? source.payment_method_types[0] : null);
}
export function extractFeeCents(source?: Partial<StripeObject>): number | null {
  const charge = expanded(expanded(source?.payment_intent)?.latest_charge) ?? expanded(source?.latest_charge) ?? source?.charges?.data[0] ?? expanded(source?.charge);
  const tx = source?.balance_transaction ?? charge?.balance_transaction;
  return tx && typeof tx === "object" && Number.isInteger(tx.fee) ? tx.fee! : null;
}
