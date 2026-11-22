import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { ClientSecretForm } from "./client-secret-form";

vi.mock("@/i18n", async importOriginal => {
  const i18n = await importOriginal<typeof import("@/i18n")>();
  return { ...i18n, useI18n: () => ({ t: i18n.formatMessage }) };
});

it("links the app's name, labels the Discord controls, and shows the install redirect in the copy field", () => {
  const portal = "https://discord.com/developers/applications/123/oauth2";
  const redirect = "https://bots.example/auth/install/callback";
  const html = renderToStaticMarkup(<ClientSecretForm appName="Juniper" oauthPortalUrl={portal}
    installRedirectUri={redirect} busy={false} onSecret={async () => {}} />).replaceAll("&#x27;", "'");
  expect(html).toContain(`href="${portal}" target="_blank"`);
  expect(html).toContain("Juniper's OAuth2 page<span class=\"sr-only\"> (opens in a new tab)</span></a>");
  expect(html).toContain("Under <strong>Redirects</strong>, add this link, then press <strong>Save Changes</strong>.");
  expect(html).toContain(`value="${redirect}"`);
  expect(html).toContain("On the same page, under <strong>Client Secret</strong>, press <strong>Reset Secret</strong> and confirm. Copy the new secret and paste it below.");
});
