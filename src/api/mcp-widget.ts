/**
 * The bot card the MCP server's get_bot, publish_bot and add_to_channel show (src/api/mcp.ts): the bot's emoji, name and
 * what it does, draft or live, where it is ("Live in #general on Server", and how to try it), how its live version
 * failed lately, and the last lines of its test channel. Not in Discord yet, it asks which server: one camelBot is
 * already in with the person's bots (their `servers`), then a channel there, through add_to_channel; or another server, on Discord's own screen with a link made
 * at the click (get_install_link: a link lasts 30 minutes), after which the card checks again (get_bot) when the person
 * comes back to it. One page, no network and nothing loaded from elsewhere (its CSP allows no domains): it reads the
 * tool's structured result from the host (window.openai.toolOutput, or the MCP Apps bridge's
 * ui/notifications/tool-result), calls tools through window.openai.callTool (without it, the card only links to
 * Discord's screen), keeps the latest result in its widget state, and opens links through the host. What people do on it
 * is noted through record_card_event (shown, picker shown, a server picked, Discord's screen or Discord opened).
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
.here{font-weight:650;font-size:15px;overflow-wrap:anywhere}.here::before{content:"";display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--live);margin-right:8px;vertical-align:middle}
button{border:0;border-radius:8px;padding:8px 14px;font:inherit;font-weight:600;cursor:pointer;background:var(--accent);color:#fff}
button.secondary{background:var(--chip);color:var(--fg)}button[disabled]{opacity:.5;cursor:default}
.pick{display:grid;gap:8px;border:1px solid var(--line);border-radius:10px;padding:12px}.ask{font-weight:650}
.server{display:flex;justify-content:space-between;align-items:center;gap:8px;width:100%;text-align:left;background:var(--chip);color:var(--fg);font-weight:500}
.server b{font-weight:650;overflow-wrap:anywhere}.server small{display:block;color:var(--muted);font-size:12px;font-weight:400}.server .go{color:var(--accent);flex:none}
select{width:100%;font:inherit;padding:8px 10px;border-radius:8px;border:1px solid var(--line);background:var(--bg);color:var(--fg)}
.problem{color:var(--error);font-size:13px;overflow-wrap:anywhere}
.log{margin:0;padding:10px 12px;background:var(--chip);border-radius:8px;font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto}
.failing{font-size:13px;color:var(--error);overflow-wrap:anywhere}.label{font-size:11px;text-transform:uppercase;letter-spacing:.04em;color:var(--muted);margin-bottom:4px}.empty{color:var(--muted);padding:16px}
</style></head><body><div id="root" class="empty">Loading…</div>
<script>
(function () {
  var root = document.getElementById("root");
  var data = null;
  // What the card is doing: picking a server (step "server") or a channel (the result's picker), which call is under
  // way, the last call's problem, and whether Discord's screen was opened (checked again on coming back).
  var ui = { step: null, busy: null, problem: null, away: false };
  var host = window.openai;
  var canCall = !!(host && host.callTool);
  function text(tag, cls, value) { var el = document.createElement(tag); if (cls) el.className = cls; if (value != null) el.textContent = value; return el; }
  function button(label, cls, onclick) { var el = text("button", cls, label); el.type = "button"; if (ui.busy) el.disabled = true; el.onclick = onclick; return el; }
  function open(href) {
    if (!href) return;
    if (host && host.openExternal) host.openExternal({ href: href });
    else if (window.parent !== window) window.parent.postMessage({ jsonrpc: "2.0", id: Date.now(), method: "ui/open-link", params: { url: href } }, "*");
    else window.open(href, "_blank", "noopener");
  }
  function theme() {
    var dark = host && host.theme ? host.theme === "dark" : window.matchMedia && matchMedia("(prefers-color-scheme: dark)").matches;
    document.documentElement.dataset.theme = dark ? "dark" : "light";
  }
  /** A tool's result: its structured content, or the JSON its text ends with; an error's text as { error }. */
  function resultOf(response) {
    if (!response) return { error: "No answer from camelBots." };
    var said = response.content && response.content[0] && response.content[0].text || (typeof response.result === "string" ? response.result : "");
    if (response.isError) return { error: said || "camelBots couldn't do that." };
    if (response.structuredContent) return response.structuredContent;
    try { return JSON.parse(said.slice(said.indexOf("{"))); } catch (e) { return { error: said || "camelBots couldn't do that." }; }
  }
  function call(name, args, busy) {
    ui.busy = busy; ui.problem = null; render();
    return Promise.resolve().then(function () { return host.callTool(name, args); }).then(resultOf, function (error) { return { error: (error && error.message) || "camelBots couldn't be reached." }; })
      .then(function (result) { ui.busy = null; if (result.error) { ui.problem = result.error; render(); return null; } return result; });
  }
  var kept = host && host.widgetState || {};
  var noted = kept.noted || {};
  function keep() { try { if (host && host.setWidgetState) host.setWidgetState({ data: data, at: Date.now(), noted: noted }); } catch (e) {} }
  /** What happened on the card, for camelBots' counts (record_card_event: the event's name only); once a card for some. */
  function note(event, once) {
    if (!canCall || !data || (once && noted[event])) return;
    if (once) { noted[event] = true; keep(); }
    Promise.resolve().then(function () { return host.callTool("record_card_event", { bot: data.bot.id, event: event }); }).catch(function () {});
  }
  function take(value, fromCard) {
    if (!value || typeof value !== "object" || !value.bot) return;
    data = value;
    if (value.added) ui.step = null;
    if (fromCard) keep();
    note("rendered", true);
    render();
  }
  /** Discord's own screen, with a link made now (one on the card may be past its 30 minutes). */
  function toDiscord() {
    var install = data.install || {};
    note("discord_pressed");
    if (!canCall) { open(install.url); return; }
    call("get_install_link", { bot: data.bot.id }, "link").then(function (result) {
      var url = result && result.install && result.install.url || install.url;
      if (url) { ui.away = true; open(url); }
      render();
    });
  }
  function pickServer(server) {
    note("server_picked");
    call("add_to_channel", { bot: data.bot.id, server: server.id }, "server:" + server.id).then(function (result) { if (result) { ui.step = "channel"; take(result, true); } });
  }
  function addTo(server, channel) {
    call("add_to_channel", { bot: data.bot.id, server: server, channel: channel }, "add").then(function (result) { if (result) take(result, true); });
  }
  function members(count) { return count == null ? "" : count === 1 ? "1 member" : count + " members"; }
  function choice(title, about, busy, onclick) {
    var row = button("", "server", onclick);
    var label = text("span");
    label.appendChild(text("b", null, title));
    if (about) label.appendChild(text("small", null, about));
    row.appendChild(label);
    row.appendChild(text("span", "go", ui.busy === busy ? "…" : "›"));
    return row;
  }
  function serverStep(box) {
    var servers = data.servers || [];
    note("picker_shown", true);
    box.appendChild(text("div", "ask", "Which server is this for?"));
    servers.forEach(function (server) {
      var about = [members(server.members)];
      if (server.members != null && server.members <= 3) about.push("only you will see it there");
      else if (server.bots && server.bots.length) about.push("@" + server.bots.slice(0, 2).join(", @") + " there");
      box.appendChild(choice(server.name, about.filter(Boolean).join(" · "), "server:" + server.id, function () { pickServer(server); }));
    });
    box.appendChild(choice(servers.length ? "Another server" : "Pick a server on Discord", "Discord asks you to pick one you manage", "link", toDiscord));
    if (servers.length && servers.every(function (server) { return server.members != null && server.members <= 3; })) {
      box.appendChild(text("div", "where", "A bot is for the people in its server: add it where your group is, or invite a friend to try it."));
    }
  }
  function channelStep(box) {
    var picker = data.picker;
    box.appendChild(text("div", "ask", "Which channel in " + picker.server.name + "?"));
    if (!picker.channels.length) {
      box.appendChild(text("div", "where", "camelBot can't see any text channel there. In Discord, give it View Channel and Send Messages in one, then try again."));
      box.appendChild(button("Try again", "secondary", function () { pickServer(picker.server); }));
      return;
    }
    var select = document.createElement("select");
    select.setAttribute("aria-label", "Channel");
    var groups = {};
    picker.channels.forEach(function (channel) {
      var option = text("option", null, channel.name);
      option.value = channel.id;
      if (channel.id === picker.suggested) option.selected = true;
      var parent = select;
      if (channel.category) {
        if (!groups[channel.category]) { groups[channel.category] = document.createElement("optgroup"); groups[channel.category].label = channel.category; select.appendChild(groups[channel.category]); }
        parent = groups[channel.category];
      }
      parent.appendChild(option);
    });
    box.appendChild(select);
    var actions = text("div", "actions");
    actions.appendChild(button(ui.busy === "add" ? "Adding…" : "Add it here", null, function () { addTo(picker.server.id, select.value); }));
    actions.appendChild(button("Another server", "secondary", function () { ui.step = "server"; data.picker = null; data.refused = null; render(); }));
    box.appendChild(actions);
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
    status.appendChild(text("span", "dot " + (bot.status || "draft")));
    var label = bot.status === "live" ? "Live" : bot.status === "error" ? "Live, last event failed" : bot.status === "paused" ? "Paused" : "Draft";
    if (bot.publishedVersion) label += " · v" + bot.publishedVersion;
    if (bot.publishedVersion && bot.unpublishedChanges) label += " · unpublished changes";
    if (data.published) label = "Published v" + data.published;
    status.appendChild(text("span", null, label));
    who.appendChild(status);
    head.appendChild(who);
    root.appendChild(head);
    if (bot.description) root.appendChild(text("div", "desc", bot.description));
    var failing = data.failingLately;
    if (failing && failing.count) root.appendChild(text("div", "failing", "Failed " + failing.count + (failing.count === 1 ? " time" : " times") + " in the last " + failing.hours + " hours (" + failing.kind + ")" + (failing.latestLine ? ": " + failing.latestLine : "")));
    var places = bot.installedIn || [];
    // The picker: asked for (Add to another channel), or not in Discord with servers to offer, or a channel to pick.
    var picking = canCall && !install.why && !!(ui.step || data.picker || (!places.length && (data.servers || []).length));
    if (places.length && !picking) {
      var first = places[0];
      var where = first.channel === "every channel" ? "every channel of " + first.server : first.channel + " on " + first.server;
      root.appendChild(text("div", "here", (bot.status === "paused" ? "Paused in " : "Live in ") + where + (places.length > 1 ? " (+" + (places.length - 1) + " more)" : "")));
      root.appendChild(text("div", "where", "Try it: type / in " + (first.channel === "every channel" ? "any channel there" : first.channel) + " to use its commands, and ask a friend to try it."));
      var actions = text("div", "actions");
      actions.appendChild(button("Open in Discord", null, function () { note("open_in_discord"); open("https://discord.com/channels/" + first.serverId + (first.channelId ? "/" + first.channelId : "")); }));
      if (canCall && !install.why) actions.appendChild(button("Add to another channel", "secondary", function () { ui.step = "server"; data.picker = null; render(); }));
      else if (install.url) actions.appendChild(button("Add to another server", "secondary", toDiscord));
      if (bot.page) actions.appendChild(button("Open in camelBots", "secondary", function () { open(bot.page); }));
      root.appendChild(actions);
    } else {
      if (!places.length) root.appendChild(text("div", "where", !(bot.publishedVersion || data.published) ? "Not in a Discord server yet."
        : bot.chatsInDms ? "You can talk to it in your Discord DMs with camelBot. It isn't in a server channel yet, so nobody in a server can use it."
        : "Not in a channel yet: a bot only answers in the channels it's added to."));
      if (picking) {
        var box = text("div", "pick");
        if (data.refused) box.appendChild(text("div", "problem", data.refused.message));
        if (data.picker && ui.step !== "server") channelStep(box); else serverStep(box);
        root.appendChild(box);
      } else {
        var row = text("div", "actions");
        var add = button(ui.busy === "link" ? "Opening…" : "Add to Discord", null, toDiscord);
        if (!install.url) { add.disabled = true; add.title = install.why || ""; }
        row.appendChild(add);
        if (bot.page) row.appendChild(button("Open in camelBots", "secondary", function () { open(bot.page); }));
        root.appendChild(row);
      }
      if (install.why) root.appendChild(text("div", "where", install.why));
    }
    if (ui.problem) root.appendChild(text("div", "problem", ui.problem));
    if (data.testChannel && data.testChannel.length) {
      var log = text("div");
      log.appendChild(text("div", "label", "Test channel"));
      log.appendChild(text("pre", "log", data.testChannel.join("\\n")));
      root.appendChild(log);
    }
  }
  // Back from Discord's screen (and the channel page after it): the card checks again.
  function back() {
    if (!ui.away || !canCall || document.visibilityState === "hidden" || !data) return;
    ui.away = false;
    call("get_bot", { bot: data.bot.id }, "check").then(function (result) { if (result) take(result, true); });
  }
  window.addEventListener("focus", back);
  document.addEventListener("visibilitychange", back);
  if (kept.data) take(kept.data); else if (host && host.toolOutput) take(host.toolOutput);
  window.addEventListener("openai:set_globals", function (event) {
    var globals = event.detail && event.detail.globals;
    if (globals && globals.toolOutput && !data) take(globals.toolOutput); else render();
  });
  // The MCP Apps bridge: the host posts the tool's result.
  window.addEventListener("message", function (event) {
    var message = event.data;
    if (message && message.jsonrpc === "2.0" && message.method === "ui/notifications/tool-result" && message.params) take(message.params.structuredContent);
  });
  if (window.parent !== window) window.parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: { appInfo: { name: "camelbots-bot-card", version: "2" }, appCapabilities: {}, protocolVersion: "2025-06-18" } }, "*");
  setTimeout(function () { if (!data) render(); }, 1500);
})();
</script></body></html>`;
