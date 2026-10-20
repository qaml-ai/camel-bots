/**
 * The page the install callback answers with when the browser it came back to isn't signed in as the bot's owner
 * (Discord's screen finished in another browser, or Discord's own in-app one): the web app's pages need a session,
 * this one doesn't. It says what happened, which server (its picture and name, so a wrong pick shows), and what to do
 * next.
 */

const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export interface InstallPage {
  ok: boolean;
  title: string;
  detail: string;
  /** The server it was added to: shown with its picture, so a server with a near-identical name can be told apart. */
  guild?: { id: string; name: string | null; iconUrl: string | null };
  /** What to do next, in order (a voice bot's: join a call, unmute, its join command, its name). */
  steps?: string[];
  /** Buttons, the first one the main one. */
  links: Array<{ label: string; href: string }>;
  /** The browser tab's title (by default, whether it was added to Discord). */
  tab?: string;
  /** A button that posts a form (hidden `fields`) to `action`, before the links: the main one then. */
  form?: { action: string; fields: Record<string, string>; label: string };
}

const initials = (name: string) => name.split(/\s+/).map(word => [...word][0] ?? "").join("").slice(0, 2);

export function installPage(page: InstallPage, status = 200): Response {
  const links = page.links.map((link, index) => `<a class="${index || page.form ? "secondary" : "primary"}" href="${escape(link.href)}">${escape(link.label)}</a>`).join("");
  const form = page.form
    ? `<form method="post" action="${escape(page.form.action)}">${Object.entries(page.form.fields).map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join("")}<button class="primary" type="submit">${escape(page.form.label)}</button></form>`
    : "";
  const guild = page.guild?.name
    ? `<div class="guild">${page.guild.iconUrl ? `<img src="${escape(page.guild.iconUrl)}" alt="">` : `<span class="initials" aria-hidden="true">${escape(initials(page.guild.name))}</span>`}<span><b>${escape(page.guild.name)}</b><small>Server</small></span></div>`
    : "";
  const steps = page.steps?.length ? `<h2>What next</h2><ol>${page.steps.map(step => `<li>${escape(step)}</li>`).join("")}</ol>` : "";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(page.tab ?? (page.ok ? "Added to Discord" : "Not added to Discord"))} · camel bots</title>
<style>
:root{color-scheme:light dark;--bg:#f2f3f5;--card:#fff;--text:#2e3338;--muted:#5c5e66;--brand:#5865f2;--line:#e3e5e8}
@media (prefers-color-scheme:dark){:root{--bg:#313338;--card:#2b2d31;--text:#dbdee1;--muted:#949ba4;--line:#3f4147}}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px;box-sizing:border-box}
main{max-width:420px;width:100%;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 20px;color:var(--muted)}
h2{font-size:14px;margin:0 0 8px}ol{margin:0 0 20px;padding-left:20px;color:var(--muted);font-size:14px}li{margin-bottom:6px}
.guild{display:flex;align-items:center;gap:10px;border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin:0 0 16px}
.guild img,.guild .initials{width:32px;height:32px;border-radius:50%;flex:none}
.guild .initials{display:grid;place-items:center;background:var(--brand);color:#fff;font-size:12px;font-weight:600}
.guild span{display:grid;min-width:0}.guild b{overflow-wrap:anywhere}.guild small{color:var(--muted);font-size:12px}
a,button{display:block;width:100%;box-sizing:border-box;text-align:center;padding:10px 14px;border-radius:6px;text-decoration:none;font:inherit;font-weight:600;margin-top:8px;border:0;cursor:pointer}form{margin:0}
.primary{background:var(--brand);color:#fff}.secondary{border:1px solid var(--line);color:var(--text)}
</style></head>
<body><main><h1>${page.ok ? "✅ " : ""}${escape(page.title)}</h1>${guild}<p>${escape(page.detail)}</p>${steps}${form}${links}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
