import type { FrontDoorSource } from "@shared/front-door";
import { signInRef } from "./sign-in";

/**
 * How a visit to the front door (`/` signed out: the sign-in page) came, as it's counted (src/shared/front-door.ts),
 * never which site or link: back from a sign-in that didn't finish (`?signinError=`), with a source the server keeps
 * (`?ref=`, signInRef), from another site's page (the browser's referrer, its origin not this app's), else direct.
 * Pure, so it's tested without a browser.
 */
export function frontDoorSource(at: { search: string; referrer: string; origin: string }): FrontDoorSource {
  if (new URLSearchParams(at.search).has("signinError")) return "retry";
  if (signInRef(at.search)) return "ref";
  let from: string | null = null;
  try {
    from = at.referrer ? new URL(at.referrer).origin : null;
  } catch {
    // Not a URL: as none.
  }
  return from && from !== "null" && from !== at.origin ? "referrer" : "direct";
}

/**
 * The view to count for this page load (frontDoorSource), from how the browser loaded it (`navigation`, the
 * navigation entry's type): none for a reload, which is the same visit again, and a retry for Back or Forward (Back
 * from Discord's sign-in, the one way this page leaves in the same tab).
 */
export function frontDoorVisit(at: { navigation: string | undefined; search: string; referrer: string; origin: string }): FrontDoorSource | null {
  if (at.navigation === "reload") return null;
  if (at.navigation === "back_forward") return "retry";
  return frontDoorSource(at);
}
