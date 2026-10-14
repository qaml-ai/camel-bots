// The emails camel bots sends its users, in one look (src/api/user-email.ts): the code, Get help's confirmation, and
// the owner notices. Each has HTML beside its text, which stays as it was (the notices' text is also their DM); every
// value is escaped; each owner notice shows its status and its button. Who they go to is in contact-email, help and
// owner-notices' tests.
import { test } from "node:test";
import assert from "node:assert/strict";
import { emailCodeEmail, helpConfirmationEmail, type HelpRow } from "../src/api/help-emails.ts";
import { breakerNotice, offlineNotice, portalUrl, recoveredNotice, tokenPageUrl, type DownReason } from "../src/ops/owner-notices.ts";
import { STATUS, button, heading, note, paragraph, userEmail } from "../src/api/user-email.ts";

const publicUrl = "https://bots.example";
const evil = `"><script>alert('x')</script> & co`;
const escaped = "&quot;&gt;&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt; &amp; co";
const down = (reason: DownReason, change: Partial<Parameters<typeof offlineNotice>[0]> = {}) =>
  ({ app: "500000000000000001", appName: "Trivia Toad", bot: "b-toad", botName: "trivia-toad", reason, detail: null, ...change });
const request = (change: Partial<HelpRow> = {}): HelpRow => ({
  id: "HR-7KQ2", summary: "Trivia Toad stopped answering /trivia start", details: "It stopped.\n\nSince this morning.",
  created_at: new Date("2026-10-13T10:42:00.000Z"), reply_email: "pat@example.com", reply_email_source: "discord",
  context: {
    topic: "bot_not_working", blocking: "high", botId: "b-toad",
    who: { id: "1", name: "Pat", username: "pat", createdAt: null, lastSeenAt: null, builderAgent: null },
    bot: { id: "b-toad", name: "trivia-toad", emoji: "🐸", status: "live", servers: [], app: { id: "2", name: "Trivia Toad", status: "ready" }, release: null, worker: null, last24h: null, ops: { url: `${publicUrl}/ops`, command: "x" } },
    errors: [], reports: [], usage: null, page: null, browser: null, screen: null, release: null, node: null, unavailable: [],
  },
  ...change,
});

/** Every user email, as sent. */
const all = () => [
  emailCodeEmail("042117", publicUrl),
  helpConfirmationEmail(request(), publicUrl),
  ...(["needs_token", "disabled", "offline"] as const).map(reason => offlineNotice(down(reason), publicUrl)),
  recoveredNotice({ bot: "b-toad", botName: "trivia-toad", appName: "Trivia Toad" }, publicUrl),
  breakerNotice({ id: "b-toad", name: "trivia-toad" }, { kind: "members", max: 20, until: new Date("2030-01-02T03:04:00Z") }, publicUrl),
];

// Read as a reader sees it, so a change of style alone breaks no test.
const ENTITIES: Record<string, string> = { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: "\"", middot: "·" };
/** What some HTML shows: its text, tags dropped, entities decoded, spaces collapsed. */
const visible = (html: string) => html.replace(/<[^>]*>/g, "")
  .replace(/&(?:#(\d+)|#x([0-9a-f]+)|(\w+));/gi, (entity, dec?: string, hex?: string, name?: string) =>
    dec ? String.fromCodePoint(Number(dec)) : hex ? String.fromCodePoint(parseInt(hex, 16)) : ENTITIES[name!] ?? entity)
  .replace(/\s+/g, " ").trim();
/** The first <tag> whose attributes include `attrs`: its attributes, its HTML and what it shows. */
const element = (html: string, tag: string, attrs = "") => {
  const match = new RegExp(`<${tag}\\b([^>]*${attrs}[^>]*)>([\\s\\S]*?)</${tag}>`).exec(html);
  assert.ok(match, `<${tag}${attrs ? ` ${attrs}` : ""}>`);
  return { attrs: match[1]!, html: match[2]!, text: visible(match[2]!) };
};
/** The links that are buttons (one in each ce-btn table): their attributes, where each goes and what it says. */
const buttonLinks = (html: string) => [...html.matchAll(/<table\b[^>]*class="ce-btn"[^>]*>[\s\S]*?<a\b([^>]*)>([\s\S]*?)<\/a>/g)]
  .map(([, attrs, label]) => ({ attrs: attrs!, href: visible(/\shref="([^"]*)"/.exec(attrs!)?.[1] ?? ""), label: visible(label!) }));
const buttons = (html: string) => buttonLinks(html).map(({ href, label }) => ({ href, label }));
/** The colour of the bar on the left of the first embed. */
const embedBar = (html: string) => /class="ce-embed"[^>]*border-left:[^;"]*(#[0-9a-f]{6})/.exec(html)?.[1];

test("every user email has HTML in the one look: mail-safe, light and dark, the logo beside a text wordmark", () => {
  for (const email of all()) {
    const { html } = email;
    assert.ok(html.startsWith("<!doctype html>\n<html lang=\"en\""), email.subject);
    assert.ok(html.includes(`<title>${email.subject.replace(/'/g, "&#39;")}</title>`), email.subject);
    // Every table is for layout, and says so.
    assert.equal(html.match(/<table\b(?![^>]*role="presentation")/g), null, email.subject);
    assert.ok(html.includes("max-width:600px"));
    assert.ok(html.includes('<meta name="color-scheme" content="light dark">') && html.includes("@media (prefers-color-scheme:dark)"));
    assert.match(html, /font-family:'Inter',/);
    // The hidden preheader, the blurple band, and the logo with its size and alt beside the wordmark.
    assert.match(html, /<div style="display:none;[^"]*mso-hide:all">[^<]+/);
    assert.ok(html.includes('bgcolor="#5865f2"'));
    assert.deepEqual(html.match(/<img\b[^>]*>/g)?.length, 1);
    assert.match(html, /<img src="https:\/\/bots\.example\/apple-touch-icon\.png" width="40" height="40" alt="camel bots"/);
    assert.ok(html.includes(">camel bots</span>"), "the wordmark");
    assert.ok(html.includes("camel bots</a> &middot; camelAI</p>"), "the footer");
  }
  // Without the app's URL: the wordmark alone, nothing linked.
  const bare = userEmail({ title: "t", preheader: "p", body: [], footer: [] });
  assert.ok(!bare.includes("<img") && !bare.includes("<a "));
});

test("the code email: its text as it was, and the code as plain digits in its code block", () => {
  const email = emailCodeEmail("042117", publicUrl);
  assert.equal(email.subject, "Your camel bots code: 042117");
  assert.equal(email.text, "Your camel bots code is 042117. Enter it in camel bots to confirm this email. It expires in 15 minutes. If you didn't ask for it, you can ignore this email.\n");
  // Just the digits: spaced by letter-spacing, so it copies as typed.
  assert.match(email.html, /class="ce-h ce-code" style="[^"]*letter-spacing:\d+px[^"]*">042117<\/p>/);
  assert.ok(email.html.includes("Enter it in camel bots to confirm this email. It expires in 15 minutes."));
  assert.ok(email.html.includes("If you didn&#39;t ask for it, you can ignore this email."));
  assert.ok(!emailCodeEmail(`<b>1</b>&"`, publicUrl).html.includes("<b>1</b>"));
});

test("the confirmation escapes what the user wrote, and its bot's name", () => {
  const sneaky = request({ id: "HR-<b>", summary: evil, details: `${evil}\n\n${evil}` });
  sneaky.context.who.name = evil;
  sneaky.context.bot!.app!.name = evil;
  const email = helpConfirmationEmail(sneaky, publicUrl);
  assert.equal(email.subject, `We got your request: ${evil}`);
  assert.ok(!email.html.includes("<script>") && !email.html.includes("HR-<b>"));
  assert.ok(email.html.includes(`Hey ${escaped}, we&#39;ve got your request`));
  assert.ok(email.html.includes(`${escaped}\n\n${escaped}`), "the quote, line breaks kept");
  assert.ok(email.html.includes(`>${escaped}</p>`), "the bot");
  assert.ok(email.html.includes(">HR-&lt;b&gt;</strong>"));
  assert.ok(email.html.includes(`href="https://discord.gg/7aMc7s9V3h"`) && email.html.includes(">Join the camelAI Discord</a>"));
});

test("each offline notice: the red Offline pill, the bot named in the headline, its details, and its button", () => {
  const cases: Array<[DownReason, string, string, string]> = [
    ["needs_token", "Needs a new token", tokenPageUrl(publicUrl, "b-toad"), "Give it a new token"],
    ["disabled", "Turned off", `${publicUrl}/bots/b-toad`, "Open trivia-toad"],
    ["offline", "Can’t connect", `${publicUrl}/bots/b-toad`, "Open trivia-toad"],
  ];
  for (const [reason, status, href, label] of cases) {
    const { html, text } = offlineNotice(down(reason), publicUrl);
    const pill = element(html, "td", 'class="ce-pill-offline"');
    assert.equal(pill.text, "● Offline", reason);
    assert.ok(pill.attrs.includes(`bgcolor="${STATUS.offline.tint}"`) && pill.html.includes(`color:${STATUS.offline.color}`), reason);
    assert.equal(element(html, "h1").text, "@trivia-toad is offline", reason);
    assert.equal(embedBar(html), STATUS.offline.color, reason);
    assert.ok(html.includes(`>${status}</p>`), `${reason}: ${status}`);
    assert.deepEqual(buttons(html), [{ href, label }], `${reason}: the button`);
    // The opt-out, as in the text.
    assert.ok(text.includes(`turn off "Tell me when a bot has a problem"`));
    assert.ok(html.includes(`You get this because you run @trivia-toad on camel bots.`) && html.includes("turn off “Tell me when a bot has a problem”."), reason);
  }
  const token = offlineNotice(down("needs_token"), publicUrl).html;
  assert.ok(token.includes(`href="${portalUrl("500000000000000001")}"`), "step 1 links to Discord's Bot page");
  assert.ok(token.includes("Never paste your token in Discord or in a chat."));
  assert.ok(offlineNotice(down("offline", { detail: "Discord refused the Message Content intent (4014)" }), publicUrl).html.includes(">Discord refused the Message Content intent (4014)</p>"));
  assert.ok(!offlineNotice(down("offline"), publicUrl).html.includes("What Discord said"));
});

test("back online: the green pill, and its button opens the bot", () => {
  const { html } = recoveredNotice({ bot: "b-toad", botName: "trivia-toad", appName: "Trivia Toad" }, publicUrl);
  const pill = element(html, "td", 'class="ce-pill-online"');
  assert.equal(pill.text, "● Back online");
  assert.ok(pill.attrs.includes(`bgcolor="${STATUS.online.tint}"`) && pill.html.includes(`color:${STATUS.online.color}`));
  assert.equal(element(html, "h1").text, "@trivia-toad is back online");
  assert.equal(embedBar(html), STATUS.online.color);
  assert.deepEqual(buttons(html), [{ href: `${publicUrl}/bots/b-toad`, label: "Open trivia-toad" }]);
});

test("the moderation breaker: the amber Stopped pill, why and until when, and its button to the logs", () => {
  const { html } = breakerNotice({ id: "b-toad", name: "trivia-toad" }, { kind: "members", max: 20, until: new Date("2030-01-02T03:04:00Z") }, publicUrl);
  const pill = element(html, "td", 'class="ce-pill-stopped"');
  assert.equal(pill.text, "● Stopped");
  assert.ok(pill.attrs.includes(`bgcolor="${STATUS.stopped.tint}"`) && pill.html.includes(`color:${STATUS.stopped.color}`));
  assert.equal(element(html, "h1").text, "@trivia-toad went past its limit");
  assert.equal(embedBar(html), STATUS.stopped.color);
  assert.ok(html.includes(">More than 20 members banned or kicked in 10 minutes</p>") && html.includes(">Refused until 2030-01-02 03:04 UTC</p>"));
  assert.deepEqual(buttons(html), [{ href: `${publicUrl}/bots/b-toad`, label: "See trivia-toad’s logs" }]);
});

test("the owner notices escape the bot's and the app's names and Discord's words in the HTML, never in the text", () => {
  const notices = [
    ...(["needs_token", "disabled", "offline"] as const).map(reason => offlineNotice(down(reason, { botName: evil, appName: evil, detail: evil }), publicUrl)),
    recoveredNotice({ bot: "b-toad", botName: evil, appName: evil }, publicUrl),
    breakerNotice({ id: "b-toad", name: evil }, { kind: "channels", max: 5, until: new Date("2030-01-02T03:04:00Z") }, publicUrl),
  ];
  for (const notice of notices) {
    assert.ok(!notice.html.includes("<script>"), notice.subject);
    assert.ok(notice.html.includes(`@${escaped}`), notice.subject);
    assert.ok(notice.text.includes(`@${evil}`), "the text (and the DM) as it was");
  }
  assert.ok(notices[2]!.html.includes(`>${escaped}</p>`), "Discord's words");
});

test("a long name wraps on a phone: the headline, text, button and footer break a word too long for the line, inline", () => {
  // Inline, not in the <style> blocks: a mail app that drops them (Gmail with a non-Gmail account) wraps them too.
  const wraps = (attrs: string) => {
    const style = /\sstyle="([^"]*)"/.exec(attrs)?.[1] ?? "";
    return style.includes("word-break:break-word") && style.includes("overflow-wrap:anywhere");
  };
  assert.ok(wraps(element(heading("x"), "h1").attrs), "heading");
  assert.ok(wraps(element(paragraph("x"), "p").attrs), "paragraph");
  assert.ok(wraps(element(note("x"), "p").attrs), "note");
  assert.ok(wraps(buttonLinks(button("https://bots.example/bots/b-1", "x"))[0]!.attrs), "button");
  assert.ok(wraps(element(userEmail({ title: "t", preheader: "p", body: [], footer: ["x"] }), "p").attrs), "footer");

  // As sent: a bot's name is one word of up to 32 characters, and an app's can be one long word too.
  const bot = "community_moderation_helper_bot1", app = "CommunityModerationAssistantBotX";
  const { html } = offlineNotice(down("disabled", { botName: bot, appName: app }), publicUrl);
  const headline = element(html, "h1");
  assert.ok(headline.text === `@${bot} is offline` && wraps(headline.attrs), "the headline naming the bot");
  const text = element(html, "p", 'class="ce-text"');
  assert.ok(text.text.includes(app) && wraps(text.attrs), "the paragraph naming the app");
  const [link] = buttonLinks(html);
  assert.ok(link!.label === `Open ${bot}` && wraps(link!.attrs), "the button naming the bot");
  const why = new RegExp(`<p\\b([^>]*)>You get this because you run @${bot} on camel bots\\.</p>`).exec(html);
  assert.ok(why && wraps(why[1]!), "the footer naming the bot");
});
