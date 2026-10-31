#!/usr/bin/env -S node --experimental-strip-types --disable-warning=ExperimentalWarning
// Every email camel bots sends its users, rendered with realistic made-up data, to look at in a browser
// (src/api/user-email.ts): the 6-digit code, Get help's confirmation, each offline notice, back online, and the
// moderation breaker's. Writes <name>.html and <name>.txt for each, and an index.html listing them with their subjects.
// Sends nothing and reads no database.
//
//   scripts/email-preview.ts [out-dir] [--public-url https://bots.camelai.com]
//
// out-dir defaults to email-preview/ (git ignores it). The logo loads from the public URL's /apple-touch-icon.png.
import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { emailCodeEmail, helpConfirmationEmail, type HelpRow } from "../src/api/help-emails.ts";
import { escapeHtml } from "../src/api/http.ts";
import { breakerNotice, hiddenNotice, offlineNotice, permissionNotice, placementNotice, recoveredNotice, templateUpdateNotice, type TemplateUpdateNoticeKind } from "../src/ops/owner-notices.ts";
import { readChangelog } from "../src/templates/changelog.ts";
import { firstUserNotice, followUpNotice } from "../src/ops/first-user-notices.ts";

const args = process.argv.slice(2);
const flag = args.indexOf("--public-url");
const publicUrl = flag >= 0 ? args.splice(flag, 2)[1] : "https://bots.camelai.com";
if (!publicUrl || !URL.canParse(publicUrl) || !/^https?:$/.test(new URL(publicUrl).protocol)) {
  console.error(`--public-url needs the app's URL, as https://bots.camelai.com${publicUrl ? ` (got ${JSON.stringify(publicUrl)})` : ""}.\nusage: scripts/email-preview.ts [out-dir] [--public-url https://bots.camelai.com]`);
  process.exit(2);
}
const out = resolve(args[0] ?? "email-preview");

const request: HelpRow = {
  id: "HR-7KQ2",
  summary: "Trivia Toad stopped answering /trivia start",
  details: "Trivia Toad stopped answering /trivia start in #trivia-night this morning. Discord just says \"The application did not respond\", but /trivia score still works.\n\nI didn't change anything since last night's version, and it was fine for our Thursday game. Could you take a look before tonight?",
  created_at: new Date("2026-10-13T10:42:00.000Z"),
  reply_email: "pat@example.com",
  reply_email_source: "discord",
  context: {
    topic: "bot_not_working", blocking: "high", botId: "b-toad",
    who: { id: "104857600123456789", name: "Pat", username: "patbuilds", createdAt: "2026-09-21T08:00:00.000Z", lastSeenAt: "2026-10-13T10:41:00.000Z", builderAgent: null },
    bot: {
      id: "b-toad", name: "trivia-toad", emoji: "🐸", status: "live", servers: [{ name: "Pond Trivia Club", channels: ["trivia-night"] }],
      app: { id: "1290001234567890123", name: "Trivia Toad", status: "ready" }, release: { version: 14, at: "2026-10-12T22:17:00.000Z" },
      worker: null, last24h: { used: 40, failed: 16 }, ops: { url: `${publicUrl}/ops`, command: "scripts/ops.ts bot b-toad" },
    },
    errors: [], reports: [], usage: null, page: null, browser: null, screen: null, release: null, node: null, unavailable: [],
  },
};
const down = { app: "1290001234567890123", appName: "Trivia Toad", bot: "b-toad", botName: "trivia-toad", detail: null };

/** Each email: its file name, what it is, who it goes to, and the email. */
const emails: Array<{ name: string; label: string; to: string; email: { subject: string; text: string; html: string } }> = [
  { name: "email-code", label: "6-digit email code", to: "To: the address being added", email: emailCodeEmail("042117", publicUrl) },
  { name: "help-confirmation", label: "Get help: confirmation", to: "To: support · CC: the user · Reply-To: support", email: helpConfirmationEmail(request, publicUrl) },
  { name: "offline-needs-token", label: "Bot offline: Discord reset its token", to: "To: the bot's owner", email: offlineNotice({ ...down, reason: "needs_token" }, publicUrl) },
  { name: "offline-disabled", label: "Bot offline: its app is turned off", to: "To: the bot's owner", email: offlineNotice({ ...down, reason: "disabled" }, publicUrl) },
  { name: "offline", label: "Bot offline: can't connect", to: "To: the bot's owner", email: offlineNotice({ ...down, reason: "offline", detail: "Discord refused the Message Content intent (4014)" }, publicUrl) },
  { name: "back-online", label: "Bot back online", to: "To: the bot's owner", email: recoveredNotice(down, publicUrl) },
  { name: "missing-permissions", label: "Bot's sends refused for Missing Permissions", to: "To: the bot's owner", email: permissionNotice({ bot: "b-toad", botName: "trivia-toad", appName: null, refused: 12, channels: [{ id: "1290001234567890124", name: "general", guildName: "Toad Hall", permission: "Send Messages", refused: 12 }] }, publicUrl) },
  { name: "hidden-channels", label: "Bot added to a channel it can't view", to: "To: the bot's owner", email: hiddenNotice({ bot: "b-toad", botName: "trivia-toad", appName: "Trivia Toad", channels: [{ id: "1290001234567890125", name: "staff", guildName: "Toad Hall" }] }, publicUrl) },
  { name: "no-channel", label: "Bot published but in no channel", to: "To: the bot's owner", email: placementNotice({ bot: "b-toad", botName: "trivia-toad", appName: null, kind: "no_channel", servers: [] }, publicUrl) },
  { name: "no-channel-dms", label: "Bot that chats in DMs, in no channel", to: "To: the bot's owner", email: placementNotice({ bot: "b-toad", botName: "trivia-toad", appName: null, kind: "no_channel", servers: [], dmChat: true }, publicUrl) },
  { name: "app-not-in-server", label: "Own app not in its channels' server", to: "To: the bot's owner", email: placementNotice({ bot: "b-toad", botName: "trivia-toad", appName: "Trivia Toad", kind: "app_not_in_server", servers: ["Toad Hall"] }, publicUrl) },
  { name: "breaker", label: "Bot's actions stopped (moderation breaker)", to: "To: the bot's owner", email: breakerNotice({ id: "b-toad", name: "trivia-toad" }, { kind: "members", max: 20, until: new Date("2026-10-13T11:12:00.000Z") }, publicUrl) },
  { name: "follow-up", label: "Day-3 follow-up (nobody else used it yet)", to: "To: the bot's owner", email: followUpNotice({ bot: { id: "b-toad", name: "trivia-toad" }, appName: null, text: "Hi, I'm trivia-toad. Here's what I can do:\n- /trivia-toad ask · Ask a trivia question", guild: { id: "1", name: "Pond Trivia Club" }, channel: { id: "2", name: "trivia-night" } }, publicUrl, `${publicUrl}/auth/tips/stop?t=example`).email },
  { name: "first-user", label: "First user besides the owner", to: "To: the bot's owner", email: firstUserNotice({ id: "b-toad", name: "trivia-toad" }, "Someone in Pond Trivia Club just used /trivia-toad ask.", "weekly leaderboards", publicUrl, `${publicUrl}/auth/tips/stop?t=example`).email },
  ...(["applied", "blocked", "held", "manifest-changed", "draft-waiting", "failed"] as TemplateUpdateNoticeKind[]).map(kind => ({
    name: `template-update-${kind}`, label: `Template update: ${kind}`, to: "To: the bot's owner",
    email: templateUpdateNotice({ kind, bot: "b-toad", botName: "trivia-toad", fixes: readChangelog().entries,
      files: ["lib/core/panel.ts", "lib/helpdesk/settings.ts", "lib/character/history.ts", "lib/character/index.ts"], from: 14, to: 15 }, publicUrl),
  })),
];

mkdirSync(out, { recursive: true });
for (const { name, email } of emails) {
  writeFileSync(join(out, `${name}.html`), email.html);
  writeFileSync(join(out, `${name}.txt`), `Subject: ${email.subject}\n\n${email.text}`);
}
writeFileSync(join(out, "index.html"), `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>camel bots emails</title>
<style>body{margin:0;padding:32px 24px;background:#f2f3f5;font:15px/1.5 'Inter','Helvetica Neue',Helvetica,Arial,sans-serif;color:#2e3338}h1{margin:0 0 4px;font-size:22px}
p{margin:0 0 24px;color:#5c5e66}li{margin:0 0 14px}a{color:#4752c4;font-weight:600}small{display:block;color:#5c5e66}</style></head><body>
<h1>camel bots: user emails</h1><p>Made-up data, rendered by scripts/email-preview.ts with ${escapeHtml(publicUrl)}.</p><ol>
${emails.map(({ name, label, to, email }) => `<li><a href="${name}.html">${escapeHtml(label)}</a> · <a href="${name}.txt">text</a><small>Subject: ${escapeHtml(email.subject)}</small><small>${escapeHtml(to)}</small></li>`).join("\n")}
</ol></body></html>`);
console.log(`${emails.length} emails in ${out}/index.html`);
