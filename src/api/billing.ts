import { z } from "zod";
import { STRIPE_PRODUCTS } from "../app/stripe-client.ts";
import type { StripePurchases } from "../app/stripe-purchases.ts";
import type { Session } from "./auth.ts";
import { ApiError, body, json, type Route } from "./http.ts";

const portalInput = z.object({ returnPath: z.string().optional() }).strict();
const checkoutInput = portalInput.extend({ product: z.enum(STRIPE_PRODUCTS), trigger: z.string().max(500).optional() });
type Context = { session: Session | null };

export function registerBillingRoutes(route: (method: string, path: string, handler: Route<Context>["handler"]) => void,
  deps: { stripePurchases?: StripePurchases; signedIn: (context: Context) => Session }) {
  const billing = () => {
    if (!deps.stripePurchases) throw new ApiError(404, "billing_off", "Web checkout is unavailable");
    return deps.stripePurchases;
  };
  route("GET", "/api/billing/config", async (_request, _params, ctx) => {
    const { user } = deps.signedIn(ctx);
    return json(await deps.stripePurchases?.billingConfig(user.id) ?? { enabled: false, products: [], hasPortal: false, subscriptionProvider: null });
  });
  route("POST", "/api/billing/checkout", async (request, _params, ctx) => {
    const { user } = deps.signedIn(ctx);
    const stripe = billing();
    const input = await body(request, checkoutInput);
    await stripe.limitRequest(user.id, "checkout");
    return json(await stripe.createCheckout(user.id, { ...input, name: user.name }));
  });
  route("POST", "/api/billing/portal", async (request, _params, ctx) => {
    const { user } = deps.signedIn(ctx);
    const stripe = billing();
    const input = request.body ? await body(request, portalInput) : {};
    await stripe.limitRequest(user.id, "portal");
    return json(await stripe.createPortal(user.id, input.returnPath));
  });
  route("GET", "/api/billing/checkout/:sessionId", async (_request, params, ctx) => {
    const { user } = deps.signedIn(ctx);
    return json(await billing().confirmCheckout(user.id, params.sessionId));
  });
}
