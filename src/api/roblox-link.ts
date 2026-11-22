import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { HostError } from "../discord/index.ts";
import { guardedFetch, lacksScope } from "../discord/invalid-requests.ts";
import { cookies } from "./http.ts";
import { clientNetwork } from "./client-limit.ts";
import { browserOf } from "../ops/browser.ts";
import { PAGE_STYLE, escape } from "./install-page.ts";
import type { Roblox } from "../app/roblox.ts";
import type { RobloxLink, RobloxLinks } from "../app/roblox-links.ts";

/**
 * camel's Roblox link page (ctx.roblox.linkUrl; docs/guides.md "Roblox"): where a person links their Roblox account to
 * their Discord account, once for every camel bot, and unlinks it.
 *
 * 1. **Discord** says who they are: its sign-in with `identify` only, on the website's sign-in app (so it works while
 *    camelBot can't be approved), through the web sign-in's redirect (/auth/discord/callback, state kind `rblx`: no new
 *    redirect in Discord's portal, and no camel bots account made). It finishes only in the browser it started in (a
 *    start cookie, as main sign-in's) and uses PKCE. The answer is a cookie (`__Host-camel_rblx`, sealed, 30 minutes)
 *    naming their Discord account. Discord's token is dropped at once, unrevoked: revoking it would end every token of
 *    the person's authorization of that app, their camel bots website sign-in's too.
 * 2. **Roblox** says which account is theirs: its OAuth 2.0 sign-in (`openid profile`, with PKCE) when camel has a
 *    Roblox app (ROBLOX_CLIENT_ID and ROBLOX_CLIENT_SECRET; without them the page offers only the code), or a code of
 *    words they put in their Roblox profile's About, which the page reads back. The state carries the Discord account
 *    and must match the cookie's, so nobody can finish a link in someone else's browser. Roblox's token is revoked as
 *    soon as it said who they are: nothing of Roblox's is kept.
 * 3. The link (roblox_links) replaces any they had. The page shows it, says who sees it, and unlinks it.
 *
 * Both callbacks answer only with redirects, never a page at their own address: a code is bound to the PKCE challenge of the link Discord or Roblox was opened with, not to its state, so
 * someone could send a person a link with their own challenge and another state, and ask them to paste back the
 * address they land on. A code that comes back to the wrong browser is also spent when it can be (its token dropped,
 * Roblox's grant revoked).
 *
 * Every outcome is logged (`roblox_link`); codes, tokens and states never are.
 */

export const LINK_PATH = "/roblox/link";
const ROBLOX_PATH = `${LINK_PATH}/roblox`;
/** Roblox's redirect: the URL its OAuth app lists (docs/operations/roblox.md). */
export const ROBLOX_CALLBACK_PATH = `${LINK_PATH}/callback`;
const CODE_PATH = `${LINK_PATH}/code`;
const CHECK_PATH = `${LINK_PATH}/check`;
const UNLINK_PATH = `${LINK_PATH}/unlink`;
/** Where a callback that didn't finish sends the browser: a page by its key (NOTICES), with no code in the address. */
const NOTICE_PATH = `${LINK_PATH}/notice`;
const WHO_COOKIE = "__Host-camel_rblx";
/** The browser Discord's step started in: one at a time (a new step replaces it), so they never pile up. */
const START_COOKIE = "__Host-camel_rblx_start";
const CODE_COOKIE = "__Host-camel_rblx_code";
/** How long the page knows who they are, and how long a step's state (Discord's, Roblox's, a code) lasts. */
export const LINK_MS = 30 * 60_000;
/** Plain words Roblox's text filter leaves alone (it hides numbers and odd strings in profiles). */
const WORDS = ["apple", "river", "candle", "tiger", "maple", "rocket", "garden", "silver", "pepper", "falcon", "harbor", "meadow", "lantern", "orange",
  "pillow", "thunder", "violet", "walnut", "yellow", "anchor", "basket", "cactus", "dolphin", "engine", "forest", "giraffe", "helmet", "island",
  "jacket", "kitten", "ladder", "mirror", "noodle", "otter", "planet", "quilt", "rabbit", "saddle", "teapot", "button", "valley", "window", "zebra"];

/** Main sign-in's redirect (Auth.redirectUri), which every app the website signs in with lists: Discord's step comes back there. */
export const DISCORD_CALLBACK_PATH = "/auth/discord/callback";

/**
 * Discord's step's state: k `rblx`, e when it expires, n a nonce (its start cookie's and PKCE's), c the Discord app it
 * signs in with, whose secret exchanges its code. A state made before 2026-11-20 has no `c`: it came back through the
 * install callback, bound to no browser, and is refused as expired.
 */
export interface RobloxLinkClaim { k: "rblx"; e: number; n: string; c?: string }
/**
 * Who the page is for (its cookie): k `rbxw`, d their Discord id, u their name there, e when it expires. Each sealed
 * value has its own `k`, so none passes for another (or for an install's state, which has none).
 */
interface Who { k: "rbxw"; d: string; u: string; e: number }

export interface RobloxLinkConfig {
  links: RobloxLinks;
  roblox: Roblox;
  publicUrl: string;
  /** The web's seal (src/api/auth.ts): signed, so nobody changes a state or cookie. */
  seal(value: string): string;
  unseal(sealed: string | undefined): string | null;
  /** The Discord app it signs in with (identify): the website's sign-in app when there is one, else camel's (webSigninClient). */
  discord: { clientId: string; clientSecret: string; apiBase?: string; oauthBase?: string };
  /** camel's Roblox OAuth app; without it, the page links by a profile code only. */
  oauth?: { clientId: string; clientSecret: string; base?: string };
  fetch?: typeof globalThis.fetch;
}

const log = (outcome: string, fields: Record<string, unknown> = {}) => console.log(JSON.stringify({ type: "roblox_link", outcome, ...fields }));

/** A code of five plain words. */
export const linkCode = () => Array.from({ length: 5 }, () => WORDS[randomInt(WORDS.length)]).join(" ");

interface Page {
  title: string;
  detail: string;
  ok?: boolean;
  notice?: string;
  code?: string;
  /** Forms, each a button posting to `action`, with an optional text field. */
  forms?: Array<{ action: string; label: string; secondary?: boolean; input?: { name: string; label: string; placeholder?: string; value?: string } }>;
  links?: Array<{ label: string; href: string }>;
  /** Lines under it, smaller. */
  small?: string;
}

function page(content: Page, status = 200, headers: Record<string, string> | Array<[string, string]> = []): Response {
  const forms = (content.forms ?? []).map(form => `<form method="post" action="${escape(form.action)}">${form.input
    ? `<label for="${escape(form.input.name)}">${escape(form.input.label)}</label><input id="${escape(form.input.name)}" name="${escape(form.input.name)}" autocomplete="off" required${form.input.placeholder ? ` placeholder="${escape(form.input.placeholder)}"` : ""}${form.input.value ? ` value="${escape(form.input.value)}"` : ""}>`
    : ""}<button class="${form.secondary ? "secondary" : "primary"}" type="submit">${escape(form.label)}</button></form>`).join("");
  const links = (content.links ?? []).map(link => `<a class="secondary" href="${escape(link.href)}">${escape(link.label)}</a>`).join("");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Link Roblox · camel bots</title>
<style>${PAGE_STYLE}form+form{margin-top:12px}small{display:block;color:var(--muted);font-size:13px;margin-top:16px}</style></head>
<body><main><h1>${content.ok ? "✅ " : ""}${escape(content.title)}</h1><p>${escape(content.detail)}</p>${content.notice ? `<div class="notice" role="alert">${escape(content.notice)}</div>` : ""}${content.code ? `<div class="code">${escape(content.code)}</div>` : ""}${forms}${links}${content.small ? `<small>${escape(content.small)}</small>` : ""}</main></body></html>`;
  const response = new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "same-origin" } });
  for (const [name, value] of Array.isArray(headers) ? headers : Object.entries(headers)) response.headers.append(name, value);
  return response;
}

const cookie = (name: string, value: string, maxAgeMs: number) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${Math.round(maxAgeMs / 1000)}`;
const redirect = (location: string, setCookies: string[] = []) => {
  const response = new Response(null, { status: 302, headers: { location, "cache-control": "no-store" } });
  for (const line of setCookies) response.headers.append("set-cookie", line);
  return response;
};
/** A state's nonce: 16 base64url characters. */
const isNonce = (nonce: unknown): nonce is string => typeof nonce === "string" && /^[A-Za-z0-9_-]{16}$/.test(nonce);

/** The pages a callback's refusal shows, by key. */
const NOTICES = new Map<string, { content: Page; status: number }>([
  ["again", { status: 400, content: { title: "Start again here", detail: "This Discord sign-in started in another browser or app, or a newer one replaced it, so it can't finish here. Start again in this one.", links: [{ label: "Start again", href: LINK_PATH }] } }],
  ["expired", { status: 400, content: { title: "This page expired", detail: "Open the link again to start over.", links: [{ label: "Start over", href: LINK_PATH }] } }],
  ["declined", { status: 400, content: { title: "Not linked", detail: "Discord didn't say who you are, so nothing changed.", links: [{ label: "Try again", href: LINK_PATH }] } }],
  ["failed", { status: 502, content: { title: "Not linked", detail: "Discord didn't say who you are. Try again in a moment.", links: [{ label: "Try again", href: LINK_PATH }] } }],
  ["other_account", { status: 400, content: { title: "Not linked", detail: "This sign-in was started for another Discord account. Start again here.", links: [{ label: "Start over", href: LINK_PATH }] } }],
]);
/** What the page for someone says after Roblox's sign-in came back without a link, by key (`?notice=`). */
const HOME_NOTICES = new Map<string, string>([
  ["roblox_declined", "Roblox didn't link your account (you may have cancelled). Nothing changed."],
  ["roblox_failed", "Roblox didn't say which account is yours. Try again in a moment."],
  ["roblox_off", "Linking with Roblox's sign-in isn't on here: use a code in your profile."],
]);
/**
 * A callback's redirect (to a page of this one): its address ends in "#", so a fragment the callback came with (a code
 * or token some sign-ins can be asked to put there) isn't carried on to the page, where it could be copied.
 */
const fromCallback = (location: string, setCookies: string[] = []) => redirect(`${location}#`, setCookies);
const toNotice = (key: string, setCookies: string[] = []) => fromCallback(`${NOTICE_PATH}?why=${key}`, setCookies);

export interface RobloxLinkPages {
  /** /roblox/link and its steps; null for any other path. */
  handle(request: Request): Promise<Response | null>;
  /** A state of Discord's step (sealed, kind `rblx`), or null: how the callbacks tell it from a sign-in's or an install's. */
  claimOf(state: string | null): RobloxLinkClaim | null;
  /** Discord's step came back (main sign-in's callback, or the install callback for a state made before 2026-11-20). */
  discordBack(request: Request, url: URL, claim: RobloxLinkClaim): Promise<Response>;
}

export function robloxLinkPages(config: RobloxLinkConfig): RobloxLinkPages {
  const fetch = config.fetch ?? globalThis.fetch;
  const origin = new URL(config.publicUrl).origin;
  const discordRedirect = new URL(DISCORD_CALLBACK_PATH, config.publicUrl).toString();
  const robloxRedirect = new URL(ROBLOX_CALLBACK_PATH, config.publicUrl).toString();
  const discordApi = (config.discord.apiBase ?? "https://discord.com/api/v10").replace(/\/$/, "");
  const discordSite = (config.discord.oauthBase ?? "https://discord.com").replace(/\/$/, "");
  const robloxOAuth = (config.oauth?.base ?? "https://apis.roblox.com/oauth").replace(/\/$/, "");

  const sealJson = (value: object) => config.seal(Buffer.from(JSON.stringify(value)).toString("base64url"));
  const unsealJson = <T>(sealed: string | undefined): T | null => {
    const value = config.unseal(sealed);
    if (!value) return null;
    try { return JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as T; } catch { return null; }
  };
  const who = (request: Request): Who | null => {
    const found = unsealJson<Who>(cookies(request)[WHO_COOKIE]);
    return found && found.k === "rbxw" && typeof found.d === "string" && typeof found.e === "number" && found.e > Date.now() ? found : null;
  };
  /** A form of this page's own: its Origin, or without one Sec-Fetch-Site same-origin (as the install picker's). */
  const ownForm = (request: Request) => {
    // Chrome sends Origin "null" from an opaque origin (a no-referrer page, a cross-site redirect chain): judge it as none.
    const from = request.headers.get("origin");
    return from === null || from === "null" ? request.headers.get("sec-fetch-site") === "same-origin" : from === origin;
  };
  /** PKCE's verifier for a Roblox sign-in, from its state's nonce: nothing to keep between the two requests. */
  const verifier = (nonce: string) => createHash("sha256").update(config.seal(`roblox-pkce\0${nonce}`)).digest("base64url");
  /** The same for Discord's step, and its start cookie's value. Each is an HMAC of the nonce: the state shows the nonce, never these. */
  const discordVerifier = (nonce: string) => createHash("sha256").update(config.seal(`discord-pkce\0${nonce}`)).digest("base64url");
  const startMark = (nonce: string) => createHash("sha256").update(config.seal(`rblx-start\0${nonce}`)).digest("base64url");
  /** Whether `request` carries the start cookie of Discord's step with `nonce`: the browser it started in. */
  const startedHere = (request: Request, nonce: string) => {
    const mark = cookies(request)[START_COOKIE];
    if (mark === undefined) return false;
    const given = Buffer.from(mark), expected = Buffer.from(startMark(nonce));
    return given.length === expected.length && timingSafeEqual(given, expected);
  };

  /** To Discord's sign-in, marking this browser as the one it started in (replacing any step it had under way). */
  const toDiscord = (again = false) => {
    const claim: RobloxLinkClaim = { k: "rblx", e: Date.now() + LINK_MS, n: randomBytes(12).toString("base64url"), c: config.discord.clientId };
    const url = new URL(`${discordSite}/oauth2/authorize`);
    url.search = new URLSearchParams({
      client_id: config.discord.clientId, response_type: "code", redirect_uri: discordRedirect, scope: "identify",
      // Someone who allowed the app before isn't asked again, unless they asked to switch accounts.
      prompt: again ? "consent" : "none", state: sealJson(claim),
      code_challenge: createHash("sha256").update(discordVerifier(claim.n)).digest("base64url"), code_challenge_method: "S256",
    }).toString();
    // A few minutes past its state, so a step that ran out of time says so, not "another browser".
    return redirect(url.toString(), [cookie(START_COOKIE, startMark(claim.n), LINK_MS + 5 * 60_000), ...(again ? [cookie(WHO_COOKIE, "", 0)] : [])]);
  };

  /** A form's answer when the page no longer knows who they are: start over (it forgets who the browser was). */
  const expired = () => page(NOTICES.get("expired")!.content, 400, { "set-cookie": cookie(WHO_COOKIE, "", 0) });

  const linkedLine = (link: RobloxLink) => `${link.displayName} (@${link.name}, id ${link.id}), linked ${link.linkedAt.slice(0, 10)}${link.via === "profile" ? " with a profile code" : " with Roblox's sign-in"}.`;
  const SEEN = "camel bots bots in the Discord servers you're in can see the Roblox account you link (its name and id), to verify you and give you roles there. Unlink it here any time.";

  /** The page for someone Discord has said who they are. */
  const home = async (person: Who, notice?: string, status = 200): Promise<Response> => {
    const link = await config.links.get(person.d);
    const ways: Page["forms"] = [
      ...(config.oauth ? [{ action: ROBLOX_PATH, label: link ? "Link another Roblox account" : "Link with Roblox" }] : []),
      { action: CODE_PATH, label: config.oauth ? "Use a code in my Roblox profile instead" : "Get my code", secondary: !!config.oauth || !!link,
        input: { name: "username", label: "Your Roblox username", placeholder: "e.g. builderman" } },
    ];
    return page({
      title: link ? "Your Roblox account is linked" : "Link your Roblox account",
      detail: link ? `Discord @${person.u} is linked to ${linkedLine(link)}` : `You're @${person.u} on Discord. Link the Roblox account that's yours.${config.oauth ? "" : " You'll put a short code in your Roblox profile's About, and we'll check it."}`,
      ...(notice ? { notice } : {}),
      forms: [...ways, ...(link ? [{ action: UNLINK_PATH, label: "Unlink", secondary: true }] : [])],
      links: [{ label: `Not @${person.u}? Use another Discord account`, href: `${LINK_PATH}?switch=1` }],
      small: SEEN,
    }, status);
  };

  const done = (person: Who, link: RobloxLink, extra = "") => page({
    ok: true, title: `Linked to ${link.displayName}`, detail: `Discord @${person.u} is now linked to ${linkedLine(link)} Go back to Discord and press the bot's button again.${extra}`,
    links: [{ label: "Done: back to this page", href: LINK_PATH }], small: SEEN,
  }, 200, { "set-cookie": cookie(CODE_COOKIE, "", 0) });

  /**
   * Discord's code for the step with `nonce`, exchanged for its access token; null (logged) when Discord refused it.
   * Discord's calls here count for the guard as `roblox-link` (invalid-requests.ts guardedFetch), by `network`, the
   * client's (nobody is known yet), apart from sign-ins and bots; held, a call fails as Discord not answering does.
   */
  async function discordToken(code: string, nonce: string, network: string): Promise<string | null> {
    try {
      const answer = await guardedFetch({ who: "roblox-link", route: "POST /oauth2/token", actor: network }, `${discordApi}/oauth2/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ client_id: config.discord.clientId, client_secret: config.discord.clientSecret, grant_type: "authorization_code", code, redirect_uri: discordRedirect, code_verifier: discordVerifier(nonce) }),
      }, fetch);
      const body = await answer.json().catch(() => null) as { access_token?: unknown; error?: unknown; scope?: unknown } | null;
      if (answer.ok && typeof body?.access_token === "string") {
        // Not without `identify` (the scope trimmed on Discord's screen, invalid-requests.ts lacksScope).
        if (!lacksScope(body.scope, "identify")) return body.access_token;
        log("discord_scope_missing", {});
        return null;
      }
      // Its OAuth error tells a used or mismatched code (invalid_grant) from a wrong secret (invalid_client).
      log("discord_exchange_failed", { status: answer.status, error: typeof body?.error === "string" ? body.error.slice(0, 40) : null });
    } catch (error) {
      log("discord_exchange_failed", { error: (error as Error).message });
    }
    return null;
  }

  async function discordBack(request: Request, url: URL, claim: RobloxLinkClaim): Promise<Response> {
    const code = url.searchParams.get("code");
    // Made before Discord's step was bound to its browser (it names no app): it came back through the install callback.
    if (typeof claim.c !== "string" || !isNonce(claim.n)) {
      log("discord_expired", { reason: "old_state" });
      return toNotice("expired");
    }
    // The app, redirect and time its authorize link had: its code is exchanged with the first two.
    const reason = typeof claim.e !== "number" || claim.e < Date.now() ? "expired" : claim.c !== config.discord.clientId ? "other_app" : url.pathname !== DISCORD_CALLBACK_PATH ? "other_callback" : null;
    // Finished only in the browser it started in: a link to someone else's finished step never says who this one is.
    if (!startedHere(request, claim.n)) {
      // Its code is spent when it can be, unread (the token is dropped).
      const spent = reason === null && !!code && await discordToken(code, claim.n, clientNetwork(request)) !== null;
      log("discord_other_browser", { spent, ...browserOf(request.headers.get("user-agent")) });
      // A browser the page knows already (a reload after it finished, say) goes back to its own page.
      return who(request) ? fromCallback(LINK_PATH) : toNotice("again");
    }
    // Its start cookie is used once: every answer from here clears it (or, asking again, replaces it).
    const used = [cookie(START_COOKIE, "", 0)];
    if (reason) {
      log("discord_expired", { reason });
      return toNotice("expired", used);
    }
    if (!code) {
      // prompt=none for someone who never allowed the app: ask once with its screen.
      if (url.searchParams.get("error") === "consent_required" || url.searchParams.get("error") === "interaction_required") {
        log("discord_consent");
        return toDiscord(true);
      }
      log("discord_declined", { error: url.searchParams.get("error")?.slice(0, 40) ?? null });
      return toNotice("declined", used);
    }
    type Me = { id?: string; username?: string; global_name?: string | null };
    let me: Me | null = null;
    const token = await discordToken(code, claim.n, clientNetwork(request));
    if (token) {
      try {
        const user = await guardedFetch({ who: "roblox-link", route: "GET /users/@me", actor: clientNetwork(request), issued: true }, `${discordApi}/users/@me`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(10_000) }, fetch);
        if (user.ok) me = await user.json() as Me;
        if (!me?.id) log("discord_me_failed", { status: user.status });
      } catch (error) {
        log("discord_me_failed", { error: (error as Error).message });
      }
      // The token is dropped here, never kept. It isn't revoked: Discord's revoke ends every token of the person's
      // authorization of this app, which their camel bots website sign-in shares.
    }
    if (!me?.id) return toNotice("failed", used);
    const person: Who = { k: "rbxw", d: me.id, u: me.global_name || me.username || me.id, e: Date.now() + LINK_MS };
    log("discord_ok", { discordUser: person.d });
    return fromCallback(LINK_PATH, [cookie(WHO_COOKIE, sealJson(person), LINK_MS), ...used]);
  }

  type Account = { sub?: string; preferred_username?: string; nickname?: string };
  /**
   * Roblox's code for the sign-in with `nonce`, exchanged, its account read (`read`), and its grant revoked at once:
   * nothing of Roblox's is kept. The account (`{}` when not `read`), or null (logged) when Roblox refused or didn't say.
   */
  async function robloxAccount(oauth: NonNullable<RobloxLinkConfig["oauth"]>, code: string, nonce: string, read: boolean, discordUser: string | null): Promise<Account | null> {
    const credentials = { client_id: oauth.clientId, client_secret: oauth.clientSecret };
    try {
      const answer = await fetch(`${robloxOAuth}/v1/token`, {
        method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10_000),
        body: new URLSearchParams({ ...credentials, grant_type: "authorization_code", code, redirect_uri: robloxRedirect, code_verifier: verifier(nonce) }),
      });
      const tokens = answer.ok ? await answer.json() as { access_token?: string; refresh_token?: string } : null;
      if (!tokens?.access_token) {
        log("roblox_exchange_failed", { discordUser, status: answer.status });
        return null;
      }
      try {
        if (!read) return {};
        let account: Account | null = null, status = 0;
        try {
          const info = await fetch(`${robloxOAuth}/v1/userinfo`, { headers: { authorization: `Bearer ${tokens.access_token}` }, signal: AbortSignal.timeout(10_000) });
          status = info.status;
          account = info.ok ? await info.json().catch(() => null) as Account | null : null;
        } catch (error) {
          log("roblox_userinfo_failed", { discordUser, error: (error as Error).message });
          return null;
        }
        if (!account) log("roblox_userinfo_failed", { discordUser, status });
        return account;
      } finally {
        // Revoking the refresh token ends the whole grant, whatever reading the account did.
        void fetch(`${robloxOAuth}/v1/token/revoke`, {
          method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, signal: AbortSignal.timeout(10_000),
          body: new URLSearchParams({ ...credentials, token: tokens.refresh_token ?? tokens.access_token }),
        }).catch(() => {});
      }
    } catch (error) {
      log("roblox_exchange_failed", { discordUser, error: (error as Error).message });
      return null;
    }
  }

  /** Roblox's sign-in came back: who they are there, and the link. */
  async function robloxBack(request: Request, url: URL): Promise<Response> {
    const person = who(request);
    const state = unsealJson<{ k: string; d: string; e: number; n: string }>(url.searchParams.get("state") ?? "");
    if (!config.oauth) return fromCallback(`${LINK_PATH}?notice=roblox_off`);
    const live = !!state && state.k === "rbxo" && typeof state.e === "number" && state.e >= Date.now() && isNonce(state.n);
    const code = url.searchParams.get("code");
    // Finished only in the browser it started in, by the Discord account it started for. Anywhere else its code is
    // spent when it can be (its grant revoked), unread.
    if (!live || !person || state!.d !== person.d) {
      const spent = live && !!code && await robloxAccount(config.oauth, code, state!.n, false, person?.d ?? null) !== null;
      if (!live || !person) {
        log("roblox_expired", { spent });
        return toNotice("expired");
      }
      log("roblox_wrong_person", { discordUser: person.d, spent });
      return toNotice("other_account");
    }
    if (!code) {
      log("roblox_declined", { discordUser: person.d, error: url.searchParams.get("error")?.slice(0, 40) ?? null });
      return fromCallback(`${LINK_PATH}?notice=roblox_declined`);
    }
    const account = await robloxAccount(config.oauth, code, state!.n, true, person.d);
    const id = Number(account?.sub);
    // Its code was tried with this step's own verifier, but if it came with someone else's challenge it may still work
    // for them: away from this address too.
    if (!account || !Number.isSafeInteger(id) || id <= 0) {
      if (account) log("roblox_userinfo_failed", { discordUser: person.d, reason: "no_id" });
      return fromCallback(`${LINK_PATH}?notice=roblox_failed`);
    }
    const name = account.preferred_username ?? "", displayName = account.nickname || name;
    await config.links.set(person.d, { id, name, displayName }, "oauth");
    log("linked", { discordUser: person.d, robloxUser: id, via: "oauth" });
    return fromCallback(`${LINK_PATH}?notice=linked`);
  }

  async function handle(request: Request): Promise<Response | null> {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path !== LINK_PATH && !path.startsWith(`${LINK_PATH}/`)) return null;
    if (request.method === "GET" && path === LINK_PATH) {
      const person = who(request);
      if (url.searchParams.has("switch") || !person) return toDiscord(url.searchParams.has("switch"));
      const notice = url.searchParams.get("notice") ?? "";
      // Roblox's sign-in just linked them (robloxBack): the page saying so.
      const link = notice === "linked" ? await config.links.get(person.d) : null;
      return link ? done(person, link) : home(person, HOME_NOTICES.get(notice));
    }
    if (request.method === "GET" && path === ROBLOX_CALLBACK_PATH) return robloxBack(request, url);
    if (request.method === "GET" && path === NOTICE_PATH) {
      const notice = NOTICES.get(url.searchParams.get("why") ?? "") ?? NOTICES.get("expired")!;
      return page(notice.content, notice.status);
    }
    if (request.method !== "POST" || ![ROBLOX_PATH, CODE_PATH, CHECK_PATH, UNLINK_PATH].includes(path)) {
      return page({ title: "Not found", detail: "Open the link again.", links: [{ label: "Link Roblox", href: LINK_PATH }] }, 404);
    }
    if (!ownForm(request)) return page({ title: "Not linked", detail: "That form came from another site.", links: [{ label: "Start over", href: LINK_PATH }] }, 403);
    const person = who(request);
    if (!person) return expired();
    const form = new URLSearchParams(await request.text());

    if (path === ROBLOX_PATH) {
      if (!config.oauth) return home(person, "Linking with Roblox's sign-in isn't on here: use a code in your profile.", 404);
      const state = { k: "rbxo", d: person.d, e: Date.now() + LINK_MS, n: randomBytes(12).toString("base64url") };
      const to = new URL(`${robloxOAuth}/v1/authorize`);
      to.search = new URLSearchParams({
        client_id: config.oauth.clientId, response_type: "code", redirect_uri: robloxRedirect, scope: "openid profile", state: sealJson(state),
        code_challenge: createHash("sha256").update(verifier(state.n)).digest("base64url"), code_challenge_method: "S256",
      }).toString();
      return redirect(to.toString());
    }

    if (path === UNLINK_PATH) {
      const had = await config.links.remove(person.d);
      log("unlinked", { discordUser: person.d, had });
      return home(person, had ? "Unlinked. Bots no longer see a Roblox account for you." : "There was nothing to unlink.");
    }

    if (path === CODE_PATH) {
      const name = (form.get("username") ?? "").trim().replace(/^@/, "");
      let id: number | null;
      try { id = await config.roblox.idOf(name); }
      catch (error) { return home(person, error instanceof HostError ? error.message : "Roblox didn't answer. Try again in a moment.", 502); }
      if (id === null) return home(person, `There is no Roblox account named “${name}”. Use your username (after the @ on your profile), not your display name.`, 400);
      const code = linkCode();
      log("code_started", { discordUser: person.d, robloxUser: id });
      return codePage(name, code, undefined, cookie(CODE_COOKIE, sealJson({ k: "rbxc", d: person.d, r: id, n: name, c: code, e: Date.now() + LINK_MS }), LINK_MS));
    }

    // CHECK_PATH: the code they were given, in that account's profile now.
    const pending = unsealJson<{ k: string; d: string; r: number; n: string; c: string; e: number }>(cookies(request)[CODE_COOKIE]);
    if (!pending || pending.k !== "rbxc" || pending.d !== person.d || pending.e < Date.now()) return home(person, "That code expired: get a new one.", 400);
    let description: string | null;
    try { description = await config.roblox.descriptionNow(pending.r); }
    catch (error) { return codePage(pending.n, pending.c, error instanceof HostError ? error.message : "Roblox didn't answer. Try again in a moment."); }
    const words = (text: string) => text.toLowerCase().replace(/[^a-z]+/g, " ").trim();
    if (description === null || !` ${words(description)} `.includes(` ${pending.c} `)) {
      log("code_missing", { discordUser: person.d, robloxUser: pending.r });
      return codePage(pending.n, pending.c, "The code isn't in that profile's About yet. Save it there (it can take a minute to show), then check again.");
    }
    const account = await config.roblox.user(pending.r).catch(() => null);
    const link = await config.links.set(person.d, { id: pending.r, name: account?.name ?? pending.n, displayName: account?.displayName ?? pending.n }, "profile");
    log("linked", { discordUser: person.d, robloxUser: pending.r, via: "profile" });
    return done(person, link, " You can take the code out of your profile now.");
  }

  const codePage = (name: string, code: string, notice?: string, setCookie?: string) => page({
    title: `Prove @${name} is yours`,
    detail: "Put these words in that Roblox account's About (roblox.com, your profile, the pencil by About), save, then press Check.",
    code, ...(notice ? { notice } : {}),
    forms: [{ action: CHECK_PATH, label: "Check my profile" }],
    links: [{ label: "Start over", href: LINK_PATH }],
    small: "The code works for 30 minutes. You can remove it once you're linked.",
  }, notice ? 400 : 200, setCookie ? { "set-cookie": setCookie } : []);

  const claimOf = (state: string | null): RobloxLinkClaim | null => {
    const claim = unsealJson<RobloxLinkClaim>(state ?? undefined);
    return claim !== null && typeof claim === "object" && claim.k === "rblx" ? claim : null;
  };

  return { handle, claimOf, discordBack };
}
