import { CREATOR_PLATFORM_NAMES, discordProfileUrl, type CreatorProfile } from "../shared/creators.ts";
import { escapeHtml } from "./http.ts";
import type { HELP_BLOCKING, HELP_TOPICS } from "./schemas.ts";
import { COLORS, button, codeBlock, embed, heading, note, paragraph, strong, subheading, userEmail } from "./user-email.ts";

/**
 * The email of Get help (src/api/help.ts) and of adding an email (src/api/contact-email.ts), each as a subject, plain
 * text and HTML (inline CSS; the internal one has no images, so it reads the same in any mail app; the user's two are
 * in the users' look, src/api/user-email.ts):
 *  - the internal one, to the team only, with everything the app knows that helps (helpInternalEmail);
 *  - the confirmation, to the team with the user CC'd, with only what the user wrote (helpConfirmationEmail): replies
 *    on it reach both, so the whole conversation stays on one thread;
 *  - the 6-digit code (emailCodeEmail).
 * Everything the user or a bot wrote is escaped in the HTML, and subjects are one line.
 */
export type HelpTopic = typeof HELP_TOPICS[number];
export type HelpBlocking = typeof HELP_BLOCKING[number];

/** The words the web app shows for each, kept the same here. */
export const TOPIC_LABELS: Record<HelpTopic, string> = {
  bot_not_working: "My bot isn't working",
  builder_stuck: "camel-builder got stuck",
  adding_to_discord: "Adding a bot to Discord",
  account_usage: "Account & AI usage",
  feedback: "Idea or feedback",
  other: "Something else",
};
export const BLOCKING_LABELS: Record<HelpBlocking, string> = { low: "Just a question", medium: "It's slowing me down", high: "I'm blocked" };

export const CAMELAI_INVITE = "https://discord.gg/7aMc7s9V3h";
const NOT_ABOUT_A_BOT = "Not about a specific bot";

/** What the app gathered when the request was sent (issue_reports.context): what the emails are built from. */
export interface HelpContext {
  topic: HelpTopic;
  blocking: HelpBlocking;
  /** The bot the request named (`bot` is it only when it's theirs): a requestId sent again is checked against it. */
  botId: string | null;
  who: { id: string; name: string | null; username: string | null; createdAt: string | null; lastSeenAt: string | null; builderAgent: string | null };
  /** The bot it's about, when it is the user's; null: not about one. */
  bot: {
    id: string; name: string; emoji: string; status: string;
    servers: Array<{ name: string; channels: string[]; allChannels?: true }>;
    app: { id: string; name: string; status: string } | null;
    release: { version: number; at: string } | null;
    /** Its camelRun manager agent (bot_managers). */
    worker: string | null;
    last24h: { used: number; failed: number } | null;
    ops: { url: string; command: string };
  } | null;
  /** The bot's failed events in the last 24 hours, grouped by kind, most first (null: not read). */
  errors: Array<{ kind: string; reason: string; error: string; count: number; lastAt: string; example: string | null }> | null;
  /** The user's last camel-builder reports (report_issue). */
  reports: Array<{ id: string; kind: string; summary: string; at: string; replied: boolean }> | null;
  usage: { spentUsd: number; dailyUsd: number; period?: "month" } | null;
  page: string | null;
  browser: string | null;
  screen: string | null;
  release: { version: string; sha: string | null } | null;
  node: string | null;
  /** The parts whose lookups failed: shown as unknown, not as empty. */
  unavailable: string[];
}
/** A help request as stored (issue_reports, kind 'help'). */
export interface HelpRow {
  id: string;
  summary: string;
  details: string | null;
  context: HelpContext;
  created_at: Date;
  reply_email: string | null;
  reply_email_source: "discord" | "added" | null;
}
export interface Email { subject: string; text: string; html: string }

/** One line: no CR, LF or other control characters (a subject is a header). */
const oneLine = (value: string) => value.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
/** A first line for a subject: 80 characters at most, then "…". */
export const clipSubject = (value: string) => {
  const line = oneLine(value);
  return line.length <= 80 ? line : `${line.slice(0, 80).trimEnd()}…`;
};
/** The description as the confirmation quotes it: 500 characters at most, then "…". */
export const quoteOf = (description: string) => {
  const text = description.trim();
  return text.length <= 500 ? text : `${text.slice(0, 500).trimEnd()}…`;
};
const utc = (iso: string | null) => iso ? `${iso.slice(0, 16).replace("T", " ")} UTC` : "unknown";
const dollars = (n: number) => `$${n.toFixed(2)}`;
const profileUrl = (id: string) => `https://discord.com/users/${id}`;
/** How the team names them: @handle, else their display name. */
const handleOf = (who: HelpContext["who"]) => `@${who.username ?? who.name ?? who.id}`;
const botName = (bot: NonNullable<HelpContext["bot"]>) => bot.app?.name ?? bot.name;

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const MONO = "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace";

/** A value: plain text, or HTML already escaped (links, code). */
type Cell = string | { html: string; text: string };
type Rows = Array<[string, Cell | null | undefined]>;
const present = (rows: Rows) => rows.filter((row): row is [string, Cell] => row[1] !== null && row[1] !== undefined && row[1] !== "");
const cellText = (cell: Cell) => typeof cell === "string" ? cell : cell.text;
const cellHtml = (cell: Cell) => typeof cell === "string" ? escapeHtml(cell) : cell.html;
const link = (url: string, label = url) => ({ html: `<a href="${escapeHtml(url)}" style="color:#1f5fd1;text-decoration:none">${escapeHtml(label)}</a>`, text: url });
const code = (value: string) => `<code style="font-family:${MONO};font-size:12.5px;padding:1px 5px;border:1px solid #e3e6ea;border-radius:4px;background:#f3f4f6;color:#111111">${escapeHtml(value)}</code>`;
const list = (items: Cell[], mono = false): Cell => ({
  html: `<ul style="margin:0;padding:0 0 0 18px${mono ? `;font-family:${MONO};font-size:12px` : ""}">${items.map(item => `<li style="margin:0 0 3px">${cellHtml(item)}</li>`).join("")}</ul>`,
  text: items.map(item => `\n  - ${cellText(item)}`).join(""),
});

const textRows = (rows: Rows) => present(rows).map(([label, value]) => `${label}: ${cellText(value)}`).join("\n");
const htmlRows = (rows: Rows) => `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;font-family:${FONT};font-size:13px;line-height:19px">${present(rows).map(([label, value]) =>
  `<tr><td style="padding:3px 12px 3px 0;width:128px;color:#6b7280;vertical-align:top">${escapeHtml(label)}</td><td style="padding:3px 0;color:#1f2328;vertical-align:top;word-break:break-word">${cellHtml(value)}</td></tr>`).join("")}</table>`;

function page(title: string, preheader: string, body: string) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light"><meta name="supported-color-schemes" content="light"><title>${escapeHtml(title)}</title></head>
<body style="margin:0;padding:0;background-color:#ffffff">
<div style="display:none;max-height:0;overflow:hidden">${escapeHtml(preheader)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#ffffff"><tr><td align="center" style="padding:24px 12px">
${body}
</td></tr></table></body></html>`;
}

/** The internal email's ways to reach the user, for its banner and HOW TO REPLY. */
function replyWays(row: HelpRow) {
  const { who } = row.context;
  const ops: Cell = { html: `Reply in the app with ${code(`ops reply ${row.id}`)}. It shows up in their camel-builder chat.`, text: `Reply in the app with \`ops reply ${row.id}\`. It shows up in their camel-builder chat.` };
  const discord: Cell = {
    html: `Or reach them in the camelAI Discord: <b>${escapeHtml(handleOf(who))}</b>, Discord ID ${escapeHtml(who.id)}, <a href="${escapeHtml(profileUrl(who.id))}" style="color:#1f5fd1;text-decoration:none">profile</a>.`,
    text: `Or reach them in the camelAI Discord: ${handleOf(who)}, Discord ID ${who.id}, profile: ${profileUrl(who.id)}.`,
  };
  const thread = "Reply on the 'We got your request' thread; the user is CC'd.";
  return { ops, discord, thread };
}

/** ① To the team: everything that helps, with how to reply first. `[NO EMAIL]` when the user can't get one. */
export function helpInternalEmail(row: HelpRow): Email {
  const context = row.context;
  const { who, bot } = context;
  const noEmail = !row.reply_email;
  const subject = oneLine(`[camel bots] ${noEmail ? "[NO EMAIL] " : ""}[${BLOCKING_LABELS[context.blocking]}] ${TOPIC_LABELS[context.topic]}: ${clipSubject(row.summary)} · ${handleOf(who)}`);
  const unavailable = (part: string) => context.unavailable.includes(part);
  const UNKNOWN = "unknown (the lookup failed)";
  const created = row.created_at.toISOString();
  const days = who.createdAt ? Math.max(0, Math.floor((row.created_at.getTime() - Date.parse(who.createdAt)) / 86_400_000)) : null;

  const whoRows: Rows = [
    ["Discord", {
      html: `${escapeHtml(who.name ?? "(unknown name)")}${who.username ? ` (@${escapeHtml(who.username)})` : ""} · ID ${escapeHtml(who.id)} · <a href="${escapeHtml(profileUrl(who.id))}" style="color:#1f5fd1;text-decoration:none">profile</a>`,
      text: `${who.name ?? "(unknown name)"}${who.username ? ` (@${who.username})` : ""} · ID ${who.id} · ${profileUrl(who.id)}`,
    }],
    ["Email", row.reply_email
      ? `${row.reply_email} · ${row.reply_email_source === "added" ? "added and confirmed by code" : "Discord-verified"}`
      : { html: `<span style="display:inline-block;padding:0 6px;border-radius:4px;background:#fde3e3;color:#a3191c;font-size:12px;font-weight:600">none</span> no verified email from Discord, and none added`, text: "none: no verified email from Discord, and none added" }],
    ["Account age", unavailable("who") ? UNKNOWN : days === null ? "unknown" : `${days} day${days === 1 ? "" : "s"} (since ${who.createdAt!.slice(0, 10)})`],
    ["Last seen", unavailable("who") ? UNKNOWN : utc(who.lastSeenAt)],
    ["camel-builder agent", unavailable("who") ? UNKNOWN : who.builderAgent ?? "none yet"],
  ];
  const botRows: Rows = unavailable("bot") ? [["Bot", UNKNOWN]] : !bot ? [["Bot", NOT_ABOUT_A_BOT]] : [
    ["Name", `${bot.emoji} ${botName(bot)}`],
    ["ID", bot.id],
    ["Status", bot.status],
    ["Servers", bot.servers.length ? bot.servers.map(server => `${server.name}${server.allChannels ? " (every channel)" : server.channels.length ? ` (${server.channels.map(channel => `#${channel}`).join(", ")})` : ""}`).join("; ") : "in no server"],
    ["Discord app", bot.app ? `its own: ${bot.app.name} (${bot.app.id}), ${bot.app.status}` : "the shared camel app"],
    ["Last deploy", bot.release ? `${utc(bot.release.at)}, v${bot.release.version}` : "never released"],
    ["camelRun agent", bot.worker ?? "none"],
    ["Last 24 h", bot.last24h ? `${bot.last24h.used} used, ${bot.last24h.failed} failed` : UNKNOWN],
    ["Ops", { html: `<a href="${escapeHtml(bot.ops.url)}" style="color:#1f5fd1;text-decoration:none">Open in ops</a> · ${code(bot.ops.command)}`, text: `${bot.ops.url} · ${bot.ops.command}` }],
  ];
  const whatRows: Rows = [
    ["Topic", TOPIC_LABELS[context.topic]],
    ["How blocked", `${BLOCKING_LABELS[context.blocking]} (${context.blocking})`],
  ];
  const errors: Cell | null = !bot ? null : unavailable("errors") || !context.errors ? UNKNOWN : context.errors.length
    ? list(context.errors.map(error => `${error.lastAt.slice(11, 16)} UTC ×${error.count} · ${error.kind}${error.reason !== "error" ? ` (${error.reason})` : ""}: ${error.example ?? error.error}`), true)
    : "none";
  const reports: Cell = unavailable("reports") || !context.reports ? UNKNOWN : context.reports.length
    ? list(context.reports.map(report => `${report.at.slice(0, 10)} · ${report.kind} · "${report.summary}" · ${report.id} · ${report.replied ? "replied" : "no reply yet"}`))
    : "none";
  const contextRows: Rows = [
    ["Bot errors, 24 h", errors],
    ["report_issue", reports],
    [context.usage?.period === "month" ? "Free AI used this month" : "AI usage today", context.usage ? `${dollars(context.usage.spentUsd)} of ${dollars(context.usage.dailyUsd)}` : UNKNOWN],
    ["Page", context.page ? link(context.page) : "not sent"],
    ["Browser", context.browser ?? "unknown"],
    ["Screen", context.screen ? context.screen.replace("x", " × ") : "not sent"],
    ["Request", `${row.id} · ${utc(created)}`],
    ["camel-bots", `${context.release ? `${context.release.version}, ${context.release.sha ?? "sha unknown"}` : "release unknown"}${context.node ? ` on ${context.node}` : ""}`],
    ...(context.unavailable.length ? [["Couldn't read", `${context.unavailable.join(", ")} (shown as unknown)`] as [string, Cell]] : []),
  ];
  const ways = replyWays(row);
  const steps = noEmail ? [ways.ops, ways.discord] : [ways.thread, ways.ops];
  const description = row.details ?? row.summary;

  const text = [
    noEmail ? "NO EMAIL ON FILE: this user can't get an email reply." : ways.thread,
    ...(noEmail ? [ways.ops, ways.discord].map(step => `- ${cellText(step)}`) : []),
    "",
    "WHO", textRows(whoRows), "",
    "WHICH BOT", textRows(botRows), "",
    "WHAT", textRows(whatRows), "", description, "",
    "CONTEXT", textRows(contextRows), "",
    "HOW TO REPLY", ...steps.map(step => `- ${cellText(step)}`),
  ].join("\n");

  const section = (title: string, body: string, last = false) =>
    `<tr><td style="padding:14px 14px ${last ? 14 : 4}px"><p style="margin:0 0 8px;padding-bottom:5px;border-bottom:1px solid #eceef1;font-size:11px;font-weight:700;letter-spacing:1px;color:#6b7280">${title}</p>${body}</td></tr>`;
  const stepsHtml = (items: Cell[]) => `<ul style="margin:0;padding:0 0 0 18px">${items.map(item => `<li style="margin:0 0 4px">${cellHtml(item)}</li>`).join("")}</ul>`;
  const banner = noEmail
    ? `<tr><td style="padding:10px 14px;background-color:#da373c;color:#ffffff;font-weight:700">NO EMAIL ON FILE: this user can't get an email reply.</td></tr>
<tr><td style="padding:10px 14px 12px;background-color:#fdf1f1;border-bottom:1px solid #f2d3d4">${stepsHtml([ways.ops, ways.discord])}</td></tr>`
    : `<tr><td style="padding:10px 14px;background-color:#e7e9ed;color:#2b3038;font-weight:600">${escapeHtml(ways.thread)}</td></tr>`;
  const html = page(subject, `${TOPIC_LABELS[context.topic]} from ${handleOf(who)}: ${row.summary}`, `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:640px;border:1px solid #e3e6ea;border-radius:8px;border-collapse:separate;font-family:${FONT};font-size:14px;line-height:21px;color:#1f2328;text-align:left">
${banner}
${section("WHO", htmlRows(whoRows))}
${section("WHICH BOT", htmlRows(botRows))}
${section("WHAT", `${htmlRows(whatRows)}<div style="margin:6px 0 0;padding:8px 12px;border-left:3px solid #cfd4db;background-color:#f8f9fa;white-space:pre-wrap;word-break:break-word">${escapeHtml(description)}</div>`)}
${section("CONTEXT", htmlRows(contextRows))}
${section("HOW TO REPLY", stepsHtml(steps), true)}
</table>`);
  return { subject, text: `${text}\n`, html };
}

/**
 * ② To the team with the user CC'd (only when they have an email): what they sent, and what happens next. In the
 * users' look (src/api/user-email.ts), with the logo from `publicUrl` when it is given.
 */
export function helpConfirmationEmail(row: HelpRow, publicUrl?: string): Email {
  const context = row.context;
  const subject = oneLine(`We got your request: ${clipSubject(row.summary)}`);
  const hello = `Hey ${context.who.name ?? "there"}, we've got your request and the team is on it.`;
  const bot = context.bot ? botName(context.bot) : NOT_ABOUT_A_BOT;
  const rows: Rows = [
    ["Topic", TOPIC_LABELS[context.topic]],
    ["Bot", bot],
    ["How blocked", BLOCKING_LABELS[context.blocking]],
    ["Request ID", row.id],
  ];
  const quote = quoteOf(row.details ?? row.summary);
  const next = "Reply to this email to add details, or join the camelAI Discord.";
  const text = [
    hello, "",
    textRows(rows), "",
    ...quote.split("\n").map(line => `> ${line}`), "",
    "What happens next",
    next,
    `Join the camelAI Discord: ${CAMELAI_INVITE}`, "",
    "camel bots",
  ].join("\n");
  const html = userEmail({
    title: subject, preheader: hello, publicUrl,
    body: [
      heading("We got your request"),
      paragraph(hello),
      embed({
        color: COLORS.blurple,
        fields: [
          [{ name: "Request ID", value: strong(row.id) }, { name: "Topic", value: TOPIC_LABELS[context.topic] }],
          [{ name: "Bot", value: bot }, { name: "How blocked", value: BLOCKING_LABELS[context.blocking] }],
          [{ name: "What you wrote", value: quote, quote: true }],
        ],
      }, 32),
      subheading("What happens next"),
      paragraph(next),
      button(CAMELAI_INVITE, "Join the camelAI Discord"),
    ],
    footer: [`You got this because you asked the camel bots team for help (request ${row.id}).`],
  });
  return { subject, text: `${text}\n`, html };
}

/** ③ The code that confirms an email the user is adding, with the logo from `publicUrl` when it is given. */
export function emailCodeEmail(code: string, publicUrl?: string): Email {
  const subject = `Your camel bots code: ${code}`;
  const lines = [`Your camel bots code is ${code}.`, "Enter it in camel bots to confirm this email. It expires in 15 minutes.", "If you didn't ask for it, you can ignore this email."];
  const html = userEmail({
    title: subject, preheader: lines[0], publicUrl,
    body: [
      heading("Your camel bots code"),
      paragraph(lines[1]),
      codeBlock(code, 28),
      note(lines[2]),
    ],
    footer: ["You got this because someone asked to add this address to their camel bots account."],
  });
  return { subject, text: `${lines.join(" ")}\n`, html };
}

/** A new application, to the team only. User-supplied links are escaped like Get help's. */
export function creatorApplicationEmail(application: { id: string; name: string; username: string | null; socialUrl: string; videoUrl: string }, publicUrl: string): Email {
  const subject = `New creator application: ${oneLine(application.name)}`;
  const discord = discordProfileUrl(application.id), username = application.username ? `@${application.username}` : null;
  const rows: Rows = [["Discord", discord ? { ...link(discord, username ?? discord), text: username ? `${username} (${discord})` : discord } : null], ["Social profile", link(application.socialUrl)], ["Video", link(application.videoUrl)], ["Review", link(new URL("/ops?tab=creators", publicUrl).toString())]];
  return { subject, text: `${subject}\n\n${textRows(rows)}\n`, html: page(subject, subject, htmlRows(rows)) };
}

/** A profile a weekly video added: which, its link, and what the team checks before approving. */
function addedProfile(profile: Pick<CreatorProfile, "platform" | "handle" | "url">): Cell {
  const name = `${CREATOR_PLATFORM_NAMES[profile.platform]} @${profile.handle}`, check = "Check it's the same person, and that the video says their code.";
  return { text: `${name} (${profile.url}). ${check}`, html: `${escapeHtml(name)} (${link(profile.url).html}). ${escapeHtml(check)}` };
}

/** A weekly video waiting for review, to the team only. */
export function creatorVideoEmail(video: { id: string; name: string; username: string | null; url: string; previousUrl: string | null; newProfile?: Pick<CreatorProfile, "platform" | "handle" | "url"> | null }, publicUrl: string): Email {
  const subject = `New creator video: ${oneLine(video.name)}${video.newProfile ? " (new profile)" : ""}`;
  const discord = discordProfileUrl(video.id), username = video.username ? `@${video.username}` : null;
  const rows: Rows = [["Discord", discord ? { ...link(discord, username ?? discord), text: username ? `${username} (${discord})` : discord } : null],
    ["Video", link(video.url)], ["New profile", video.newProfile ? addedProfile(video.newProfile) : null],
    ["Last approved video", video.previousUrl ? link(video.previousUrl) : null],
    ["Review", link(new URL("/ops?tab=creators", publicUrl).toString())]];
  return { subject, text: `${subject}\n\n${textRows(rows)}\n`, html: page(subject, subject, htmlRows(rows)) };
}
