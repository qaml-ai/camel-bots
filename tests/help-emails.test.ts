// Get help's emails (src/api/help-emails.ts), built from a stored request: the internal one to the team, the
// confirmation the user is CC'd on, and the code that confirms an email. Subjects are one line with the first line
// clipped to 80 characters; the confirmation quotes 500 characters at most; everything the user wrote is escaped.
import { test } from "node:test";
import assert from "node:assert/strict";
import { BLOCKING_LABELS, CAMELAI_INVITE, TOPIC_LABELS, emailCodeEmail, helpConfirmationEmail, helpInternalEmail, type HelpContext, type HelpRow } from "../src/api/help-emails.ts";
import { HELP_BLOCKING, HELP_TOPICS } from "../src/api/schemas.ts";

const context = (change: Partial<HelpContext> = {}): HelpContext => ({
  topic: "bot_not_working", blocking: "high", botId: "b-toad",
  who: { id: "104857600123456789", name: "Pat", username: "patbuilds", createdAt: "2026-09-21T08:00:00.000Z", lastSeenAt: "2026-10-13T10:41:00.000Z", builderAgent: "agt_builder" },
  bot: {
    id: "b-toad", name: "trivia-toad", emoji: "🐸", status: "live", servers: [{ name: "Pond Trivia Club", channels: ["trivia-night"] }],
    app: null, release: { version: 14, at: "2026-10-12T22:17:00.000Z" }, worker: "agt_5fd21c9e", last24h: { used: 40, failed: 16 },
    ops: { url: "https://bots.example/ops", command: "scripts/ops.ts bot b-toad" },
  },
  errors: [{ kind: "command", reason: "error", error: "TypeError: X", count: 14, lastAt: "2026-10-13T10:39:00.000Z", example: "TypeError: Cannot read properties of undefined (reading 'timer')" }],
  reports: [{ id: "rpt_1", kind: "bug", summary: "Timer test run never finished", at: "2026-10-12T09:00:00.000Z", replied: false }],
  usage: { spentUsd: 1.84, dailyUsd: 50 },
  page: "https://bots.example/bots/b-toad", browser: "Chrome 141 on macOS", screen: "1512x982",
  release: { version: "0.0.0", sha: "0123456789ab" }, node: "node-1", unavailable: [],
  ...change,
});
const row = (change: Partial<HelpRow> = {}, contextChange: Partial<HelpContext> = {}): HelpRow => ({
  id: "HR-7KQ2", summary: "Trivia Toad stopped answering /trivia start",
  details: "Trivia Toad stopped answering /trivia start\n\nSince this morning it says \"The application did not respond\".",
  context: context(contextChange), created_at: new Date("2026-10-13T10:42:00.000Z"),
  reply_email: "pat@example.com", reply_email_source: "discord",
  ...change,
});

test("every topic and blocking value has its label, as the web app shows them", () => {
  assert.deepEqual(Object.keys(TOPIC_LABELS), [...HELP_TOPICS]);
  assert.deepEqual(Object.keys(BLOCKING_LABELS), [...HELP_BLOCKING]);
  assert.equal(TOPIC_LABELS.account_usage, "Account & AI usage");
  assert.equal(BLOCKING_LABELS.medium, "It's slowing me down");
});

test("the internal email with an email: its subject, the grey banner, and every section", () => {
  const email = helpInternalEmail(row());
  assert.equal(email.subject, "[camel bots] [I'm blocked] My bot isn't working: Trivia Toad stopped answering /trivia start · @patbuilds");
  assert.ok(email.text.startsWith("Reply on the 'We got your request' thread; the user is CC'd.\n"));
  assert.ok(email.html.includes("Reply on the &#39;We got your request&#39; thread; the user is CC&#39;d."));
  assert.ok(!email.html.includes("NO EMAIL ON FILE"));
  for (const line of [
    "Discord: Pat (@patbuilds) · ID 104857600123456789 · https://discord.com/users/104857600123456789",
    "Email: pat@example.com · Discord-verified",
    "Account age: 22 days (since 2026-09-21)",
    "Last seen: 2026-10-13 10:41 UTC",
    "Name: 🐸 trivia-toad", "Status: live", "Servers: Pond Trivia Club (#trivia-night)", "Last deploy: 2026-10-12 22:17 UTC, v14",
    "camelRun agent: agt_5fd21c9e", "Last 24 h: 40 used, 16 failed", "Ops: https://bots.example/ops · scripts/ops.ts bot b-toad",
    "Topic: My bot isn't working", "How blocked: I'm blocked (high)",
    "Since this morning it says \"The application did not respond\".",
    "10:39 UTC ×14 · command: TypeError: Cannot read properties of undefined (reading 'timer')",
    "2026-10-12 · bug · \"Timer test run never finished\" · rpt_1 · no reply yet",
    "AI usage today: $1.84 of $50.00", "Page: https://bots.example/bots/b-toad", "Browser: Chrome 141 on macOS", "Screen: 1512 × 982",
    "Request: HR-7KQ2 · 2026-10-13 10:42 UTC", "camel-bots: 0.0.0, 0123456789ab on node-1",
    "- Reply in the app with `ops reply HR-7KQ2`. It shows up in their camel-builder chat.",
  ]) assert.ok(email.text.includes(line), `${line} in:\n${email.text}`);
  for (const section of ["WHO", "WHICH BOT", "WHAT", "CONTEXT", "HOW TO REPLY"]) assert.ok(email.html.includes(`>${section}</p>`), section);
  assert.ok(email.html.includes('href="https://discord.com/users/104857600123456789"'));
  // An added email says so.
  assert.ok(helpInternalEmail(row({ reply_email_source: "added" })).text.includes("Email: pat@example.com · added and confirmed by code"));
});

test("the internal email with no email: [NO EMAIL] in the subject, the red banner with both ways to reach them", () => {
  const email = helpInternalEmail(row({ reply_email: null, reply_email_source: null }, { who: { ...context().who, username: null } }));
  assert.equal(email.subject, "[camel bots] [NO EMAIL] [I'm blocked] My bot isn't working: Trivia Toad stopped answering /trivia start · @Pat");
  assert.ok(email.text.startsWith([
    "NO EMAIL ON FILE: this user can't get an email reply.",
    "- Reply in the app with `ops reply HR-7KQ2`. It shows up in their camel-builder chat.",
    "- Or reach them in the camelAI Discord: @Pat, Discord ID 104857600123456789, profile: https://discord.com/users/104857600123456789.",
  ].join("\n")), email.text);
  assert.ok(email.text.includes("Email: none: no verified email from Discord, and none added"));
  assert.ok(email.html.includes("background-color:#da373c"));
  assert.ok(email.html.includes(">NO EMAIL ON FILE: this user can't get an email reply.<"));
  assert.ok(email.html.includes("ops reply HR-7KQ2</code>"));
  // HOW TO REPLY repeats both.
  assert.equal(email.text.split("Or reach them in the camelAI Discord").length, 3);
  assert.ok(!email.text.includes("We got your request"));
});

test("the internal email labels shared monthly free AI usage", () => {
  const email = helpInternalEmail(row({}, { usage: { period: "month", spentUsd: 0.35, dailyUsd: 0.57 } }));
  assert.ok(email.text.includes("Free AI used this month: $0.35 of $0.57"));
});

test("not about a bot, and lookups that failed, are said so (unknown, not empty)", () => {
  const email = helpInternalEmail(row({}, { bot: null, errors: null, usage: null, reports: null, unavailable: ["reports", "usage"] }));
  assert.ok(email.text.includes("Bot: Not about a specific bot"));
  assert.ok(!email.text.includes("Bot errors, 24 h"));
  assert.ok(email.text.includes("report_issue: unknown (the lookup failed)"));
  assert.ok(email.text.includes("AI usage today: unknown (the lookup failed)"));
  assert.ok(email.text.includes("Couldn't read: reports, usage (shown as unknown)"));
  assert.equal(helpConfirmationEmail(row({}, { bot: null })).text.includes("Bot: Not about a specific bot"), true);
});

test("subjects: the first line clipped to 80 characters and …, one line, CR and LF stripped", () => {
  const long = "x".repeat(100);
  const internal = helpInternalEmail(row({ summary: long }));
  assert.equal(internal.subject, `[camel bots] [I'm blocked] My bot isn't working: ${"x".repeat(80)}… · @patbuilds`);
  assert.equal(helpConfirmationEmail(row({ summary: long })).subject, `We got your request: ${"x".repeat(80)}…`);
  assert.equal(helpConfirmationEmail(row({ summary: "a".repeat(80) })).subject, `We got your request: ${"a".repeat(80)}`);
  const sneaky = row({ summary: "Help\r\nBcc: someone@example.com" }, { who: { ...context().who, username: "pat\nbuilds" } });
  for (const email of [helpInternalEmail(sneaky), helpConfirmationEmail(sneaky)]) assert.doesNotMatch(email.subject, /[\r\n]/);
  assert.equal(helpConfirmationEmail(sneaky).subject, "We got your request: Help Bcc: someone@example.com");
});

test("the confirmation: hello, the summary box, the quote trimmed to 500 characters, what happens next and the invite", () => {
  const email = helpConfirmationEmail(row());
  assert.equal(email.subject, "We got your request: Trivia Toad stopped answering /trivia start");
  for (const line of ["Hey Pat, we've got your request and the team is on it.", "Topic: My bot isn't working", "Bot: trivia-toad", "How blocked: I'm blocked",
    "Request ID: HR-7KQ2", "> Trivia Toad stopped answering /trivia start", "What happens next", "Reply to this email to add details, or join the camelAI Discord.",
    `Join the camelAI Discord: ${CAMELAI_INVITE}`]) {
    assert.ok(email.text.includes(line), `${line} in:\n${email.text}`);
  }
  assert.ok(email.html.includes(`href="${CAMELAI_INVITE}"`) && email.html.includes(">Join the camelAI Discord</a>"));
  // In the users' look (src/api/user-email.ts): the blurple embed with the request, the quote kept as written.
  assert.match(email.html, /class="ce-embed"[^>]*border-left:[^;"]*#5865f2/);
  assert.ok(email.html.includes(">HR-7KQ2</strong>") && email.html.includes(">What you wrote</p>"));
  assert.ok(email.html.includes("Since this morning it says &quot;The application did not respond&quot;."));
  assert.ok(!email.html.includes("<img"), "no logo without the app's URL");
  assert.match(helpConfirmationEmail(row(), "https://bots.example").html, /<img src="https:\/\/bots\.example\/apple-touch-icon\.png" width="40" height="40" alt="camel bots"/);
  // Only what the user wrote: none of the team's context.
  for (const internal of ["agt_5fd21c9e", "TypeError", "Chrome 141", "ops reply", "rpt_1"]) assert.ok(!email.text.includes(internal) && !email.html.includes(internal), internal);
  // A bot under its own app is named as its app is.
  assert.ok(helpConfirmationEmail(row({}, { bot: { ...context().bot!, app: { id: "1", name: "Trivia Toad", status: "ready" } } })).text.includes("Bot: Trivia Toad"));

  const long = `${"y".repeat(499)} ${"z".repeat(600)}`;
  const quoted = helpConfirmationEmail(row({ details: long }));
  assert.ok(quoted.text.includes(`> ${"y".repeat(499)}…\n`), "trimmed to 500, then …");
  assert.ok(!quoted.text.includes("z"));
  const exactly = "w".repeat(500);
  assert.ok(helpConfirmationEmail(row({ details: exactly })).text.includes(`> ${exactly}\n`));
  assert.ok(!helpConfirmationEmail(row({ details: exactly })).text.includes("…"));
});

test("everything the user or a bot wrote is escaped in the HTML", () => {
  const evil = `<script>alert("x")</script> & <img src=x onerror=1>`;
  const sneaky = row({ summary: evil, details: evil }, {
    who: { ...context().who, name: evil, username: "<b>pat</b>" },
    bot: { ...context().bot!, name: evil, servers: [{ name: evil, channels: [evil] }] },
    errors: [{ kind: "command", reason: "error", error: evil, count: 1, lastAt: "2026-10-13T10:39:00.000Z", example: evil }],
    reports: [{ id: "r", kind: "bug", summary: evil, at: "2026-10-12T09:00:00.000Z", replied: true }],
    page: `https://bots.example/"><script>`,
  });
  // The internal email has no image at all; the confirmation only its logo.
  const images = (html: string) => (html.match(/<img\b[^>]*>/g) ?? []).map(img => /src="([^"]*)"/.exec(img)?.[1]);
  assert.deepEqual(images(helpInternalEmail(sneaky).html), []);
  assert.deepEqual(images(helpConfirmationEmail(sneaky, "https://bots.example").html), ["https://bots.example/apple-touch-icon.png"]);
  for (const email of [helpInternalEmail(sneaky), helpConfirmationEmail(sneaky, "https://bots.example")]) {
    assert.ok(!email.html.includes("<script>"), "no script tag");
    assert.ok(!email.html.includes("<b>pat</b>"));
    assert.ok(email.html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &lt;img src=x onerror=1&gt;"));
  }
});

test("the user agent and the reply address are escaped in the HTML too", () => {
  const sneaky = row({ reply_email: `"<b>pat</b>"@example.com` }, { browser: `Mozilla/5.0 <script>alert(1)</script> "x" & 'y'` });
  const email = helpInternalEmail(sneaky);
  assert.ok(!email.html.includes("<script>") && !email.html.includes("<b>pat</b>"));
  assert.ok(email.html.includes("Mozilla/5.0 &lt;script&gt;alert(1)&lt;/script&gt; &quot;x&quot; &amp; &#39;y&#39;"));
  assert.ok(email.html.includes("&quot;&lt;b&gt;pat&lt;/b&gt;&quot;@example.com · Discord-verified"));
  // The plain text keeps them as they are.
  assert.ok(email.text.includes(`Browser: Mozilla/5.0 <script>alert(1)</script> "x" & 'y'`));
});

test("the code email", () => {
  const email = emailCodeEmail("042117");
  assert.equal(email.subject, "Your camel bots code: 042117");
  assert.equal(email.text, "Your camel bots code is 042117. Enter it in camel bots to confirm this email. It expires in 15 minutes. If you didn't ask for it, you can ignore this email.\n");
  assert.ok(email.html.includes(">042117</p>"));
});
