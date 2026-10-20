import type { HeldSignin } from "./auth.ts";
import { escapeHtml } from "./http.ts";
import { page } from "./page.ts";

/** Where the held sign-in's page sends its form (Auth.confirm). */
export const FINISH_SIGNIN_PATH = "/auth/discord/finish";

const initials = (name: string) => [...name.trim()].slice(0, 1).join("").toUpperCase() || "?";

/**
 * The page of a sign-in that came back to another browser than it started in (Auth.finish): who it signs in, with their
 * picture and Discord @handle, so someone sent a link to another person's sign-in sees whose it is, and who that
 * browser is signed in as now, by @handle too (a name can be copied). It asks the two things that tell a real one from
 * a link someone sent: is that their username, and did they just press Authorize on Discord's screen (a link someone
 * sent never shows it). Its form finishes it here or cancels it. The browser's cookie (`held.cookie`) is set with it.
 */
export function finishSigninPage(held: HeldSignin): Response {
  const { user, username, here, path } = held;
  const name = escapeHtml(user.name);
  const picture = user.avatarUrl
    ? `<img src="${escapeHtml(user.avatarUrl)}" alt="">`
    : `<span class="initials" aria-hidden="true">${escapeHtml(initials(user.name))}</span>`;
  const handle = username ? `@${escapeHtml(username)}` : name;
  const response = page(200, "Finish signing in", `<h1>Finish signing in here?</h1>
<div class="account">${picture}<span><strong>${name}</strong>${username ? `<span>${handle} on Discord</span>` : ""}</span></div>
<p><strong>${username ? `Is ${handle} your Discord username, and did you just press Authorize on Discord?` : "Did you just press Authorize on Discord?"}</strong> If not, close this page. Someone may be trying to sign you in to their account.</p>${here ? `
<p>Finishing signs you out of ${here.username ? `@${escapeHtml(here.username)}` : `<strong>${escapeHtml(here.name)}</strong>`} and into ${handle}.</p>` : ""}${path.to === "mcp" ? `
<p>Next, you'll be asked whether to connect an app, like ChatGPT, to this account.</p>` : ""}
<p class="muted">Your sign-in started in another app and opened here. That's why we ask.</p>
<form method="post" action="${FINISH_SIGNIN_PATH}"><input type="hidden" name="hold" value="${escapeHtml(held.token)}">
<div class="actions"><button type="submit" name="decision" value="finish">Finish signing in</button><button type="submit" name="decision" value="cancel" class="secondary">Cancel</button></div></form>`,
  ["https://cdn.discordapp.com"]);
  response.headers.append("set-cookie", held.cookie);
  return response;
}
