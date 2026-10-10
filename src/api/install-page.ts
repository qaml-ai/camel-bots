/**
 * A small page of its own, which needs no session. Mostly the one the install callback answers with when the browser it came back to isn't signed in as the bot's owner
 * (Discord's screen finished in another browser, or Discord's own in-app one): the web app's pages need a session,
 * this one doesn't. It says what happened, and what to do next.
 */

const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export interface InstallPage {
  ok: boolean;
  title: string;
  detail: string;
  /** Buttons, the first one the main one. */
  links: Array<{ label: string; href: string }>;
  /** A button that POSTs to `action` (same origin), shown first. */
  form?: { action: string; label: string };
  /** The tab's title; by default whether it was added to Discord. */
  tab?: string;
}

export function installPage(page: InstallPage, status = 200): Response {
  const form = page.form ? `<form method="post" action="${escape(page.form.action)}"><button class="primary" type="submit">${escape(page.form.label)}</button></form>` : "";
  const links = form + page.links.map((link, index) => `<a class="${index || form ? "secondary" : "primary"}" href="${escape(link.href)}">${escape(link.label)}</a>`).join("");
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(page.tab ?? (page.ok ? "Added to Discord" : "Not added to Discord"))} · camel bots</title>
<style>
:root{color-scheme:light dark;--bg:#f2f3f5;--card:#fff;--text:#2e3338;--muted:#5c5e66;--brand:#5865f2;--line:#e3e5e8}
@media (prefers-color-scheme:dark){:root{--bg:#313338;--card:#2b2d31;--text:#dbdee1;--muted:#949ba4;--line:#3f4147}}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px;box-sizing:border-box}
main{max-width:420px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 20px;color:var(--muted)}
a,button{display:block;box-sizing:border-box;width:100%;text-align:center;padding:10px 14px;border-radius:6px;text-decoration:none;font:inherit;font-weight:600;margin-top:8px;border:0;cursor:pointer}form{margin:0}
.primary{background:var(--brand);color:#fff}.secondary{border:1px solid var(--line);color:var(--text)}
</style></head>
<body><main><h1>${page.ok ? "✅ " : ""}${escape(page.title)}</h1><p>${escape(page.detail)}</p>${links}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
