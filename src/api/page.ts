import { escapeHtml } from "./http.ts";
import { PRIVACY_URL, TERMS_URL } from "../shared/legal.ts";

/**
 * The pages this server draws itself, with no web app: the MCP sign-in and consent pages (src/api/oauth.ts) and the
 * page of a sign-in that came back to another browser (src/api/finish-signin.ts). Never framed or cached, and no
 * script. Referrer-Policy same-origin, never no-referrer: with no-referrer Chrome posts the pages' forms with
 * `Origin: null`, which the same-origin checks refuse. `images`: where else its pictures may come from (img-src).
 */
export function page(status: number, title: string, body: string, images: string[] = []): Response {
  return new Response(html(title, body), {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "x-frame-options": "DENY", "referrer-policy": "same-origin",
      "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src ${["'self'", ...images].join(" ")}; frame-ancestors 'none'`,
    },
  });
}

const html = (title: string, body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)} · camelBots</title><link rel="icon" href="/favicon.svg"><style>
:root{color-scheme:light dark;--bg:#f2f3f5;--fg:#060607;--muted:#5c5e66;--card:#fff;--line:#e3e5e8;--accent:#5865f2;--on:#fff;--link:#4e5bdf}
@media (prefers-color-scheme:dark){:root{--bg:#1e1f22;--fg:#f2f3f5;--muted:#b5bac1;--card:#2b2d31;--line:#3f4147;--accent:#5865f2;--on:#fff;--link:#00a8fc}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--fg);font:15px/1.5 system-ui,sans-serif;padding:16px;box-sizing:border-box}
main{max-width:440px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:28px;box-sizing:border-box}
h1{font-size:20px;margin:0 0 12px}.muted{color:var(--muted);font-size:13px}code{font-size:13px}a{color:var(--link)}
button,.button{display:inline-block;border:1px solid var(--accent);background:var(--accent);color:var(--on);border-radius:8px;padding:8px 16px;font:inherit;cursor:pointer;text-decoration:none}
.secondary{background:transparent;color:var(--fg);border-color:var(--line)}label{display:block;font-size:13px}input[type=password],input[type=email]{display:block;width:100%;box-sizing:border-box;margin:4px 0 12px;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit}
.error{color:#da373c}.or{margin-top:20px}.brand{font-weight:600;margin-bottom:16px}.destination{border:1px solid var(--line);border-radius:8px;padding:10px 12px;word-break:break-all}.destination code{font-size:15px}.legal{margin:20px 0 0;border-top:1px solid var(--line);padding-top:12px}.terms{margin:12px 0 0;font-size:13px}.terms a{text-decoration:underline}
.account{display:flex;align-items:center;gap:12px;border:1px solid var(--line);border-radius:8px;padding:10px 12px;margin:0 0 16px}.account img,.account .initials{width:40px;height:40px;border-radius:50%;flex:none}.account .initials{display:grid;place-items:center;background:var(--accent);color:var(--on);font-weight:600}.account span{display:grid;min-width:0}.account strong,.account span span{overflow-wrap:anywhere}.actions{display:flex;gap:8px;flex-wrap:wrap;margin-top:16px}
.idea{border:0;margin:20px 0 16px;padding:0;min-width:0}.idea legend{font-weight:600;padding:0;margin-bottom:8px}.chips{display:flex;flex-wrap:wrap;gap:8px;margin:4px 0 10px}
.chip{position:relative;font-size:14px}.chip input{position:absolute;opacity:0;inset:0;margin:0;cursor:pointer}.chip span{display:inline-block;border:1px solid var(--line);border-radius:999px;padding:6px 12px}
.chip input:checked+span{border-color:var(--accent);background:var(--accent);color:var(--on)}.chip input:focus-visible+span{outline:2px solid var(--link);outline-offset:2px}
.idea textarea{display:block;width:100%;box-sizing:border-box;padding:8px;border:1px solid var(--line);border-radius:8px;background:var(--bg);color:var(--fg);font:inherit;resize:vertical}
.hint{margin:8px 0 0}button.link{background:none;border:0;padding:0;color:var(--link);font-size:13px;text-decoration:underline}</style></head><body><main><div class="brand">🐫 camelBots</div>${body}
<p class="muted legal"><a href="${PRIVACY_URL}" target="_blank" rel="noreferrer">Privacy</a> · <a href="${TERMS_URL}" target="_blank" rel="noreferrer">Terms</a></p></main></body></html>`;
