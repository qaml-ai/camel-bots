/**
 * What kind of browser a request came from, for operations: where a sign-in started and finished, and where the web app
 * started or failed (docs/operations/observability.md, "After a sign-up"). Coarse on purpose, read from the User-Agent
 * and never keeping it: `device` (phone, tablet, desktop, or unknown) and `inApp`, the app whose own built-in browser it
 * is when the User-Agent says so (discord, instagram, facebook, tiktok, snapchat, twitter, reddit, line, wechat), or
 * `webview` for another app's; null for a browser of its own.
 *
 * Two blind spots. An iPad's Safari says it is a Mac (desktop). The link browsers Discord's phone apps open (Safari View
 * Controller on iOS, Chrome Custom Tabs on Android) send their browser's own User-Agent: they show as no in-app browser.
 * A sign-in that comes back in another cookie jar than it started in (`sameBrowser` false) is the sign of those.
 */
export type Device = "phone" | "tablet" | "desktop" | "unknown";
export interface BrowserKind { device: Device; inApp: string | null }

/** Apps whose built-in browser names itself in the User-Agent, first match wins. */
const IN_APP: Array<[string, RegExp]> = [
  ["discord", /\bdiscord\//i],
  ["instagram", /\bInstagram\b/],
  ["facebook", /\bFB(AN|AV|_IAB|IOS)\b|\bMessenger\b/],
  ["tiktok", /\bmusical_ly\b|\bBytedanceWebview\b|\bTikTok\b/i],
  ["snapchat", /\bSnapchat\b/i],
  ["twitter", /\bTwitter\b/],
  ["reddit", /\bReddit\//i],
  ["line", /\bLine\//],
  ["wechat", /\bMicroMessenger\b/],
];

export function browserOf(userAgent: string | null | undefined): BrowserKind {
  const ua = (userAgent ?? "").slice(0, 512);
  const apple = /\b(iPhone|iPod|iPad)\b/.test(ua);
  const android = /\bAndroid\b/.test(ua);
  const device: Device = /\biPad\b|\bTablet\b/.test(ua) || (android && !/\bMobile\b/.test(ua)) ? "tablet"
    : /\b(iPhone|iPod)\b/.test(ua) || android || /\bMobile\b/.test(ua) ? "phone"
    : /\b(Windows NT|Macintosh|X11|CrOS|Linux)\b/.test(ua) ? "desktop"
    : "unknown";
  const named = IN_APP.find(([, pattern]) => pattern.test(ua))?.[0] ?? null;
  // Another app's built-in browser: Android's WebView says `wv`; on iOS a WKWebView leaves out Safari's own token.
  const webview = (android && /;\s*wv\)/.test(ua)) || (apple && /AppleWebKit/.test(ua) && !/\bSafari\//.test(ua));
  return { device, inApp: named ?? (webview ? "webview" : null) };
}
