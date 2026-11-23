/**
 * The pages the install callback answers with when the web app's won't do: the browser it came back to isn't signed in
 * as the bot's owner (Discord's screen finished in another browser, or Discord's own in-app one), or the link was made
 * for the ChatGPT app. The web app's pages need a session, these don't. They say what happened, which server (its
 * picture and name, so a wrong pick shows), pick the channel (a form with a list), and what to do next.
 */

export const escape = (text: string) => text.replace(/[&<>"']/g, char => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);

export interface InstallPage {
  ok: boolean;
  title: string;
  detail: string;
  /** Outcome of the owner's selected test settings on a successful install. */
  testSettings?: number | "failed";
  /** The server it was added to: shown with its picture, so a server with a near-identical name can be told apart. */
  guild?: { id: string; name: string | null; iconUrl: string | null };
  /** What to do next, in order (a voice bot's: join a call, unmute, its join command, its name). */
  steps?: string[];
  /** Buttons, the first one the main one. */
  links: Array<{ label: string; href: string }>;
  /** The browser tab's title (by default, whether it was added to Discord). */
  tab?: string;
  /**
   * A button that posts a form (hidden `fields`) to `action`, before the links: the main one then. `select`, a list to
   * pick from above it (the channel picker's channels, under their categories).
   */
  form?: { action: string; fields: Record<string, string>; label: string; select?: { name: string; label: string; options: Array<{ value: string; label: string; group: string | null }>; selected?: string } };
  /** What went wrong just now (a channel that couldn't be picked), above the form. */
  notice?: string;
}

/** A form's list: its options under their groups, in order. */
function selectHtml(select: NonNullable<NonNullable<InstallPage["form"]>["select"]>): string {
  let html = "", group: string | null | undefined;
  for (const option of select.options) {
    if (option.group !== group) {
      if (group) html += "</optgroup>";
      if (option.group) html += `<optgroup label="${escape(option.group)}">`;
      group = option.group;
    }
    html += `<option value="${escape(option.value)}"${option.value === select.selected ? " selected" : ""}>${escape(option.label)}</option>`;
  }
  if (group) html += "</optgroup>";
  return `<label for="pick">${escape(select.label)}</label><select id="pick" name="${escape(select.name)}">${html}</select>`;
}

const initials = (name: string) => name.split(/\s+/).map(word => [...word][0] ?? "").join("").slice(0, 2);

/** The pages' look (the Roblox link page's too: src/api/roblox-link.ts). */
export const PAGE_STYLE = `:root{color-scheme:light dark;--bg:#f2f3f5;--card:#fff;--text:#2e3338;--muted:#5c5e66;--brand:#5865f2;--line:#e3e5e8;--error:#da373c}
@media (prefers-color-scheme:dark){:root{--bg:#313338;--card:#2b2d31;--text:#dbdee1;--muted:#949ba4;--line:#3f4147}}
body{margin:0;min-height:100dvh;display:grid;place-items:center;background:var(--bg);color:var(--text);font:16px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif;padding:16px;box-sizing:border-box}
main{max-width:420px;width:100%;box-sizing:border-box;background:var(--card);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:20px;margin:0 0 8px}p{margin:0 0 20px;color:var(--muted)}
h2{font-size:14px;margin:0 0 8px}ol{margin:0 0 20px;padding-left:20px;color:var(--muted);font-size:14px}li{margin-bottom:6px}
.guild{display:flex;align-items:center;gap:10px;border:1px solid var(--line);border-radius:8px;padding:8px 10px;margin:0 0 16px}
.guild img,.guild .initials{width:32px;height:32px;border-radius:50%;flex:none}
.guild .initials{display:grid;place-items:center;background:var(--brand);color:#fff;font-size:12px;font-weight:600}
.guild span{display:grid;min-width:0}.guild b{overflow-wrap:anywhere}.guild small{color:var(--muted);font-size:12px}
a,button{display:block;width:100%;box-sizing:border-box;text-align:center;padding:10px 14px;border-radius:6px;text-decoration:none;font:inherit;font-weight:600;margin-top:8px;border:0;cursor:pointer}form{margin:0}
.primary{background:var(--brand);color:#fff}.secondary{border:1px solid var(--line);color:var(--text)}
label{display:block;font-size:14px;font-weight:600;margin:0 0 6px}
select,input{display:block;width:100%;box-sizing:border-box;font:inherit;padding:10px 12px;border-radius:6px;border:1px solid var(--line);background:var(--card);color:var(--text);margin:0 0 4px}
.code{font:600 18px/1.4 ui-monospace,monospace;border:1px dashed var(--line);border-radius:8px;padding:12px;margin:0 0 16px;text-align:center;user-select:all}
.notice{border:1px solid var(--error);border-radius:8px;padding:10px 12px;margin:0 0 16px;font-size:14px}
`;

export function installPage(page: InstallPage, status = 200): Response {
  const links = page.links.map((link, index) => `<a class="${index || page.form ? "secondary" : "primary"}" href="${escape(link.href)}">${escape(link.label)}</a>`).join("");
  const form = page.form
    ? `<form method="post" action="${escape(page.form.action)}">${Object.entries(page.form.fields).map(([name, value]) => `<input type="hidden" name="${escape(name)}" value="${escape(value)}">`).join("")}${page.form.select ? selectHtml(page.form.select) : ""}<button class="primary" type="submit">${escape(page.form.label)}</button></form>`
    : "";
  const guild = page.guild?.name
    ? `<div class="guild">${page.guild.iconUrl ? `<img src="${escape(page.guild.iconUrl)}" alt="">` : `<span class="initials" aria-hidden="true">${escape(initials(page.guild.name))}</span>`}<span><b>${escape(page.guild.name)}</b><small>Server</small></span></div>`
    : "";
  const steps = page.steps?.length ? `<h2>What next</h2><ol>${page.steps.map(step => `<li>${escape(step)}</li>`).join("")}</ol>` : "";
  const copied = page.testSettings === "failed" ? "Your test settings didn't go live. Copy them in camel bots, under Settings."
    : page.testSettings === 1 ? "Your test setting is live too."
    : page.testSettings ? `Your ${page.testSettings} test settings are live too.` : "";
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escape(page.tab ?? (page.ok ? "Added to Discord" : "Not added to Discord"))} · camel bots</title>
<style>
${PAGE_STYLE}</style></head>
<body><main><h1>${page.ok ? "✅ " : ""}${escape(page.title)}</h1>${guild}<p>${escape(page.detail)}</p>${copied ? `<p>${escape(copied)}</p>` : ""}${page.notice ? `<div class="notice" role="alert">${escape(page.notice)}</div>` : ""}${steps}${form}${links}</main></body></html>`;
  return new Response(html, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

/**
 * Whether a request is Discord's link-preview fetcher, which names itself `Discordbot/<version>`. Discord's own apps and
 * their built-in browsers say `discord/<version>` (src/ops/browser.ts), and a browser never says this.
 */
export const isDiscordPreview = (userAgent: string | null) => /\bDiscordbot\/\d/.test(userAgent ?? "");

/**
 * What Discord's fetcher gets for a signed-out add link (/bots/:id/add): the preview it found at the end of the sign-in
 * redirect, Discord's own page for the shared app `clientId`, which tells it from these tags.
 */
export function addLinkPreview(clientId: string): Response {
  const image = `https://discord.com/api/v9/applications/${encodeURIComponent(clientId)}/og.png`;
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>camelBot • Discord App</title>
<meta name="description" content="Build your own Discord bot by describing it. camel writes, tests and hosts it for you: moderation, welcomes, tickets, games, economy, AI chat and more...">
<meta name="twitter:card" content="summary_large_image">
<meta property="og:title" content="camelBot • Discord App">
<meta property="og:site_name" content="Discord">
<meta property="og:image" content="${escape(image)}">
<meta property="og:image:type" content="image/png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
</head><body></body></html>`;
  return new Response(html, { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}

/** Public bot previews use only the same look shown on its public page. */
export function publicLinkPreview(bot: { name: string; picture: string | null; about: string | null }, publicUrl: string, textTitle?: string): Response {
  const title = textTitle ? `${textTitle} · ${bot.name}` : bot.name;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<title>${escape(title)}</title><meta property="og:title" content="${escape(title)}">
${textTitle ? '<meta name="robots" content="noindex">' : ""}
<meta property="og:site_name" content="camelBots">
${bot.picture ? `<meta property="og:image" content="${escape(new URL(bot.picture, publicUrl).toString())}">` : ""}
${!textTitle && bot.about ? `<meta property="og:description" content="${escape(bot.about)}">` : ""}
</head><body></body></html>`;
  return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });
}
