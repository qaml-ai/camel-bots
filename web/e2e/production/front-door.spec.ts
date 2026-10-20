import { expect, test } from "@playwright/test";
import { TERMS_VERSION } from "../../../src/shared/legal";

/**
 * The front door as the shipped build's real client works it: its Sign in with Discord (`/auth/discord`, agreeing to
 * the Terms, with the visitor's source), and its counts (POST /api/front-door).
 */

test("the front door counts its view and its sign-in, and signs in agreeing to the Terms, keeping the visitor's source", async ({ page }) => {
  const left: string[] = [];
  const counts: unknown[] = [];
  await page.route("**/api/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname !== "/api/front-door") return route.fulfill({ status: 401, json: { error: "signed out" } });
    expect(route.request().method()).toBe("POST");
    expect(route.request().headers()["x-requested-with"]).toBe("fetch");
    counts.push(route.request().postDataJSON());
    return route.fulfill({ status: 204 });
  });
  await page.route((url) => url.pathname === "/auth/discord", (route) => {
    const url = new URL(route.request().url());
    left.push(url.pathname + url.search);
    return route.fulfill({ contentType: "text/html", body: "<p>Discord's sign-in</p>" });
  });
  for (const path of ["/?ref=nav-login", "/?signinError=signin_cancelled"]) {
    await page.goto(path);
    await expect(page.getByRole("heading", { name: "Saw a bot made with camelAI? Make your own." })).toBeVisible();
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect(page.getByText("Discord's sign-in")).toBeVisible();
  }
  expect(left).toEqual([`/auth/discord?ref=nav-login&agree=${TERMS_VERSION}`, `/auth/discord?agree=${TERMS_VERSION}`]);
  await expect.poll(() => counts).toEqual([{ event: "view" }, { event: "sign_in" }, { event: "view" }, { event: "sign_in" }]);
});
