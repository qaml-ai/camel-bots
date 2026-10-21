/**
 * The bot card the MCP server's get_bot and publish_bot show (src/api/mcp.ts): the bot's emoji, name and what it does,
 * draft or live, where it is installed, how its live version failed lately, an Add to Discord button and the last lines
 * of its test channel. One page, no network and nothing loaded from elsewhere (its CSP allows no domains): it reads the
 * tool's structured result from the host (window.openai.toolOutput, or the MCP Apps bridge's
 * ui/notifications/tool-result) and opens links through it.
 */
export const WIDGET_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root{--bg:#fff;--fg:#060607;--muted:#5c5e66;--line:#e3e5e8;--chip:#f2f3f5;--accent:#5865f2;--live:#23a55a;--draft:#f0b232;--error:#da373c;color-scheme:light}
:root[data-theme=dark]{--bg:#2b2d31;--fg:#f2f3f5;--muted:#b5bac1;--line:#3f4147;--chip:#1e1f22;color-scheme:dark}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.45 system-ui,-apple-system,"Segoe UI",sans-serif}
.card{padding:16px;display:grid;gap:12px}.head{display:flex;gap:12px;align-items:center}
.avatar{width:48px;height:48px;border-radius:50%;background:var(--chip);display:grid;place-items:center;font-size:26px;flex:none}
.name{font-weight:650;font-size:16px;overflow-wrap:anywhere}.desc{color:var(--muted);overflow-wrap:anywhere}
.status{display:inline-flex;align-items:center;gap:6px;font-size:12px;color:var(--muted)}.dot{width:8px;height:8px;border-radius:50%;background:var(--draft)}
.dot.live{background:var(--live)}.dot.error{background:var(--error)}.dot.paused{background:var(--muted)}
.where{font-size:13px;color:var(--muted)}.actions{display:flex;gap:8px;flex-wrap:wrap}
button{border:0;border-radius:8px;padding:8px 14px;font:inherit;font-weight:600;cursor:pointer;background:var(--accent);color:#fff}
button.secondary{background:var(--chip);color:var(--fg)}button[disabled]{opacity:.5;cursor:default}
.log{margin:0;padding:10px 12px;background:var(--chip);border-radius:8px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto}
.failing{font-size:13px;color:var(--error);overflow-wrap:anywhere}.label{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin-bottom:4px}.empty{color:var(--muted);padding:16px}
</style></head><body><div id="root" class="empty">Loading…</div>
<script>
(function () {
  var root = document.getElementById("root");
  var data = null;
  function text(tag, cls, value) { var el = document.createElement(tag); if (cls) el.className = cls; if (value != null) el.textContent = value; return el; }
  function open(href) {
    if (!href) return;
    if (window.openai && window.openai.openExternal) window.openai.openExternal({ href: href });
    else if (window.parent !== window) window.parent.postMessage({ jsonrpc: "2.0", id: Date.now(), method: "ui/open-link", params: { url: href } }, "*");
    else window.open(href, "_blank", "noopener");
  }
  function theme() {
    var dark = window.openai && window.openai.theme ? window.openai.theme === "dark" : window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }
  function render() {
    theme();
    if (!data || !data.bot) { root.className = "empty"; root.textContent = "No bot to show."; return; }
    var bot = data.bot, install = data.install || {};
    root.className = "card"; root.textContent = "";
    var head = text("div", "head");
    head.appendChild(text("div", "avatar", bot.emoji || "🤖"));
    var who = text("div");
    who.appendChild(text("div", "name", "@" + bot.name));
    var status = text("div", "status");
    var dot = text("span", "dot " + (bot.status || "draft"));
    status.appendChild(dot);
    var label = bot.status === "live" ? "Live" : bot.status === "error" ? "Live, last event failed" : bot.status === "paused" ? "Paused" : "Draft";
    if (bot.publishedVersion) label += " · v" + bot.publishedVersion;
    if (bot.publishedVersion && bot.unpublishedChanges) label += " · unpublished changes";
    if (data.published) label = "Published v" + data.published;
    status.appendChild(text("span", null, label));
    who.appendChild(status);
    head.appendChild(who);
    root.appendChild(head);
    if (bot.description) root.appendChild(text("div", "desc", bot.description));
    var places = (bot.installedIn || []).map(function (p) { return p.channel + " on " + p.server; });
    root.appendChild(text("div", "where", places.length ? "In " + places.join(", ") : bot.publishedVersion || data.published ? "Not in a channel yet: a bot only answers in the channels it's added to." : "Not in a Discord server yet."));
    var failing = data.failingLately;
    if (failing && failing.count) root.appendChild(text("div", "failing", "Failed " + failing.count + (failing.count === 1 ? " time" : " times") + " in the last " + failing.hours + " hours (" + failing.kind + ")" + (failing.latestLine ? ": " + failing.latestLine : "")));
    var actions = text("div", "actions");
    var add = text("button", null, places.length ? "Add to Discord" : "Add to a channel");
    if (install.url) add.onclick = function () { open(install.url); }; else { add.disabled = true; add.title = install.why || ""; }
    actions.appendChild(add);
    if (bot.page) { var page = text("button", "secondary", "Open in camelBots"); page.onclick = function () { open(bot.page); }; actions.appendChild(page); }
    root.appendChild(actions);
    if (install.why) root.appendChild(text("div", "where", install.why));
    if (data.testChannel && data.testChannel.length) {
      var box = text("div");
      box.appendChild(text("div", "label", "Test channel"));
      box.appendChild(text("pre", "log", data.testChannel.join("\\n")));
      root.appendChild(box);
    }
  }
  function take(value) { if (value && typeof value === "object") { data = value; render(); } }
  if (window.openai && window.openai.toolOutput) take(window.openai.toolOutput);
  window.addEventListener("openai:set_globals", function (event) {
    var globals = event.detail && event.detail.globals;
    if (globals && globals.toolOutput) take(globals.toolOutput); else render();
  });
  // The MCP Apps bridge: the host posts the tool's result.
  window.addEventListener("message", function (event) {
    var message = event.data;
    if (message && message.jsonrpc === "2.0" && message.method === "ui/notifications/tool-result" && message.params) take(message.params.structuredContent);
  });
  if (window.parent !== window) window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appInfo: { name: "camelbots-bot-card", version: "1" }, appCapabilities: {}, protocolVersion: "2025-06-18" } }, "*");
  setTimeout(function () { if (!data) render(); }, 1500);
})();
</script></body></html>`;
