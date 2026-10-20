import { expect, test } from "@playwright/test";
import { TERMS_VERSION } from "../../../src/shared/legal";

/**
 * The front door (`/` signed out) as the shipped build's real client counts it: POST /api/front-door with each view and
 * Sign in with Discord press and how the visit came, never more; and its sign-in as before.
 */

test("the front door counts its view and its sign-in, with how the visit came; other pages count nothing", async ({ page }) => {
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
  const signIn = async (path: string, referer?: string) => {
    await page.goto(path, referer ? { referer } : {});
    await page.getByRole("button", { name: "Sign in with Discord" }).click();
    await expect(page.getByText("Discord's sign-in")).toBeVisible();
  };
  await signIn("/?ref=nav-login");
  await signIn("/", "https://www.google.com/");
  await signIn("/?signinError=signin_cancelled");
  await signIn("/new");
  expect(left).toEqual([
    `/auth/discord?ref=nav-login&agree=${TERMS_VERSION}`,
    `/auth/discord?agree=${TERMS_VERSION}`,
    `/auth/discord?agree=${TERMS_VERSION}`,
    `/auth/discord?next=%2Fnew&agree=${TERMS_VERSION}`,
  ]);
  await expect.poll(() => counts).toEqual([
    { event: "view", source: "ref" }, { event: "sign_in", source: "ref" },
    { event: "view", source: "referrer" }, { event: "sign_in", source: "referrer" },
    { event: "view", source: "retry" }, { event: "sign_in", source: "retry" },
  ]);
});
