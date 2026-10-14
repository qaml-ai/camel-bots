import { escapeHtml } from "./http.ts";

/**
 * The look of every email camel bots sends to its users: the 6-digit code (src/api/contact-email.ts), Get help's
 * confirmation (src/api/help.ts) and the owner notices (src/ops/owner-notices.ts). Discord's visual language as camel
 * bots, never as Discord: a grey canvas, one white card under a blurple band with the camel mark and the "camel bots"
 * wordmark, heavy headlines, embeds with a coloured left bar, solid blurple buttons, and a small footer.
 *
 * Built for mail apps: tables and inline styles do the layout, so where the <style> blocks or their media queries are
 * ignored (Outlook on Windows; Gmail with a non-Gmail account) the light design shows as is, long names wrapping too.
 * The <style> blocks only enhance: phones (narrower padding, full-width buttons), which Gmail keeps for Gmail accounts,
 * and dark mode in Apple Mail and iOS (Discord's dark greys). The logo is the only image, beside a text wordmark, so an
 * email reads complete with images blocked.
 *
 * Every helper takes plain text and escapes it (escapeHtml); `{ html }` passes HTML that is escaped already.
 */
const FONT = "'Inter', 'Helvetica Neue', Helvetica, Arial, sans-serif";
const MONO = "ui-monospace, 'SFMono-Regular', Menlo, Consolas, 'Liberation Mono', monospace";

/** Discord's light theme, and the status colours. */
export const COLORS = Object.freeze({
  blurple: "#5865f2",
  canvas: "#f2f3f5",
  card: "#ffffff",
  border: "#e3e5e8",
  heading: "#060607",
  strong: "#2e3338",
  body: "#4f5660",
  muted: "#5c5e66",
  link: "#4752c4",
  embed: "#f2f3f5",
  quote: "#c4c9ce",
  red: "#da373c",
  green: "#23a55a",
  amber: "#f0b232",
});

export type Status = "offline" | "online" | "stopped";
/** A status's pill: its colour (the dot and an embed's bar), and a tint and text dark enough to read on it (WCAG AA). */
export const STATUS: Record<Status, { label: string; color: string; tint: string; text: string }> = {
  offline: { label: "Offline", color: COLORS.red, tint: "#fbe7e8", text: "#a12828" },
  online: { label: "Back online", color: COLORS.green, tint: "#dcf3e5", text: "#17673a" },
  stopped: { label: "Stopped", color: COLORS.amber, tint: "#fcf0d4", text: "#7a4b00" },
};

/** Plain text (escaped here), or HTML that is escaped already. */
export type Content = string | { html: string };
export const htmlOf = (content: Content) => typeof content === "string" ? escapeHtml(content) : content.html;
/** Text in the heading colour and bold, inside a paragraph or a field. */
export const strong = (text: string) => ({ html: `<strong class="ce-h" style="color:${COLORS.heading};font-weight:700">${escapeHtml(text)}</strong>` });
/** A link inside text: blurple and underlined (colour alone doesn't tell it from the text around it). */
export const link = (href: string, label: string) => ({
  html: `<a href="${escapeHtml(href)}" class="ce-link" style="color:${COLORS.link};text-decoration:underline;text-underline-offset:2px;font-weight:600">${escapeHtml(label)}</a>`,
});
/** Contents one after another. */
export const join = (...parts: Content[]) => ({ html: parts.map(htmlOf).join("") });

const TEXT = `font-family:${FONT};mso-line-height-rule:exactly`;
/**
 * A word too long for its line breaks anywhere in it: a bot's name is one word of up to 32 characters, and an app's or
 * a person's name can be too. Inline, so it holds where the <style> blocks are dropped.
 */
const WRAP = "word-break:break-word;overflow-wrap:anywhere";
/** One row of the card: `inner`, between the card's side padding, with `space` px below. */
const row = (inner: string, space = 24) => `<tr><td class="ce-pad" style="padding:0 40px ${space}px;text-align:left">${inner}</td></tr>`;

/** The status pill: a dot in the status colour and its label ("● OFFLINE"). */
export function statusPill(status: Status, space = 16) {
  const { label, color, tint, text } = STATUS[status];
  return row(`<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="ce-pill-${status}" bgcolor="${tint}" style="background-color:${tint};border-radius:999px;padding:5px 12px 5px 10px;${TEXT};font-size:12px;line-height:16px;font-weight:700;letter-spacing:0.6px;text-transform:uppercase;color:${text};white-space:nowrap"><span style="color:${color};font-size:11px;line-height:16px">&#9679;</span>&nbsp;&nbsp;${escapeHtml(label)}</td></tr></table>`, space);
}

/** The last two words of a headline, kept together so it never ends on one word alone. */
const unorphaned = (text: string) => {
  const words = escapeHtml(text).split(" ");
  return words.length > 2 ? `${words.slice(0, -1).join(" ")}&nbsp;${words.at(-1)}` : words.join(" ");
};

/** The headline: big and heavy. */
export const heading = (text: Content, space = 16) =>
  row(`<h1 class="ce-h ce-h1" style="margin:0;${TEXT};font-size:28px;line-height:34px;font-weight:800;letter-spacing:-0.3px;color:${COLORS.heading};${WRAP}">${typeof text === "string" ? unorphaned(text) : text.html}</h1>`, space);

/** A section's title. */
export const subheading = (text: Content, space = 8) =>
  row(`<h2 class="ce-h" style="margin:0;${TEXT};font-size:18px;line-height:24px;font-weight:700;color:${COLORS.heading}">${htmlOf(text)}</h2>`, space);

/** Body text. */
export const paragraph = (text: Content, space = 24) =>
  row(`<p class="ce-text" style="margin:0;${TEXT};font-size:16px;line-height:24px;color:${COLORS.body};${WRAP}">${htmlOf(text)}</p>`, space);

/** Smaller, quieter text (an aside under the main content). */
export const note = (text: Content, space = 24) =>
  row(`<p class="ce-muted" style="margin:0;${TEXT};font-size:14px;line-height:20px;color:${COLORS.muted};${WRAP}">${htmlOf(text)}</p>`, space);

/**
 * A Discord-style button: a cell with the background (Outlook pads it with mso-padding-alt) holding the link, 44 px
 * tall, full width on phones. No hover: mail apps don't do it reliably.
 */
export function button(href: string, label: string, space = 24) {
  return row(`<table role="presentation" cellpadding="0" cellspacing="0" border="0" class="ce-btn"><tr><td align="center" bgcolor="${COLORS.blurple}" style="background-color:${COLORS.blurple};border-radius:4px;mso-padding-alt:12px 24px"><a href="${escapeHtml(href)}" target="_blank" style="display:inline-block;padding:12px 24px;${TEXT};font-size:16px;line-height:20px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:4px;${WRAP}">${escapeHtml(label)}</a></td></tr></table>`, space);
}

export interface EmbedField {
  name: string;
  value: Content;
  /** A Discord-style block quote (the user's own words): a grey bar, the text as written, line breaks kept. */
  quote?: boolean;
}

/**
 * A Discord embed: a light grey card with a coloured bar on its left, and fields, each a small bold name over its
 * value. `fields` is rows: a row's fields sit side by side (two at most: two still fit a phone).
 */
export function embed(options: { color: string; fields: EmbedField[][] }, space = 24) {
  const { color, fields } = options;
  const value = (field: EmbedField) => field.quote
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="ce-quote" style="border-left:4px solid ${COLORS.quote};border-radius:2px;padding:0 0 0 12px"><p class="ce-text" style="margin:0;${TEXT};font-size:15px;line-height:22px;color:${COLORS.strong};white-space:pre-wrap;word-break:break-word">${htmlOf(field.value)}</p></td></tr></table>`
    : `<p class="ce-text" style="margin:0;${TEXT};font-size:15px;line-height:22px;color:${COLORS.strong};word-break:break-word">${htmlOf(field.value)}</p>`;
  const cell = (field: EmbedField, width: number, last: boolean) =>
    `<td width="${width}%" valign="top" style="width:${width}%;padding:0 ${last ? 0 : 16}px 14px 0;vertical-align:top"><p class="ce-h" style="margin:0 0 4px;${TEXT};font-size:13px;line-height:18px;font-weight:700;color:${COLORS.heading}">${escapeHtml(field.name)}</p>${value(field)}</td>`;
  const rows = fields.filter(fieldRow => fieldRow.length).map(fieldRow => {
    const width = Math.floor(100 / fieldRow.length);
    return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr>${fieldRow.map((field, i) => cell(field, width, i === fieldRow.length - 1)).join("")}</tr></table>`;
  }).join("");
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:separate"><tr><td class="ce-embed" bgcolor="${COLORS.embed}" style="background-color:${COLORS.embed};border-left:4px solid ${color};border-radius:4px;padding:16px 16px 2px 16px">${rows}</td></tr></table>`, space);
}

/**
 * A code to type in: big, spaced, in a light code block, and still just its characters (the spacing is
 * letter-spacing), so it copies as it is. A single tap selects all of it where the app allows.
 */
export function codeBlock(code: string, space = 24) {
  // Letter-spacing follows the last digit too: as much more padding on the left keeps the digits centred.
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:separate"><tr><td class="ce-codebox" align="center" bgcolor="${COLORS.embed}" style="background-color:${COLORS.embed};border:1px solid ${COLORS.border};border-radius:8px;padding:24px 16px 24px 28px;text-align:center"><p class="ce-h ce-code" style="margin:0;font-family:${MONO};mso-line-height-rule:exactly;font-size:36px;line-height:44px;font-weight:700;letter-spacing:12px;color:${COLORS.heading};-webkit-user-select:all;user-select:all">${escapeHtml(code)}</p></td></tr></table>`, space);
}

/** Numbered steps: a small blurple-tinted number beside each. */
export function steps(items: Content[], space = 24) {
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${items.map((item, i) =>
    `<tr><td width="36" valign="top" style="width:36px;padding:0 0 ${i === items.length - 1 ? 0 : 14}px;vertical-align:top"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td class="ce-num" width="24" height="24" align="center" bgcolor="#e5e8fd" style="width:24px;height:24px;border-radius:12px;background-color:#e5e8fd;${TEXT};font-size:13px;line-height:24px;font-weight:700;color:${COLORS.link};text-align:center">${i + 1}</td></tr></table></td><td valign="top" style="padding:0 0 ${i === items.length - 1 ? 0 : 14}px;vertical-align:top"><p class="ce-text" style="margin:0;${TEXT};font-size:16px;line-height:24px;color:${COLORS.body}">${htmlOf(item)}</p></td></tr>`).join("")}</table>`, space);
}

/** A short callout in a slim embed: a coloured bar and one line of text. */
export function callout(color: string, text: Content, space = 24) {
  return row(`<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;border-collapse:separate"><tr><td class="ce-embed" bgcolor="${COLORS.embed}" style="background-color:${COLORS.embed};border-left:4px solid ${color};border-radius:4px;padding:12px 16px"><p class="ce-text" style="margin:0;${TEXT};font-size:14px;line-height:20px;color:${COLORS.strong}">${htmlOf(text)}</p></td></tr></table>`, space);
}

export interface UserEmail {
  /** The subject: the page's title. */
  title: string;
  /** What inboxes show after the subject. */
  preheader: string;
  /** The app's URL: the logo is its apple-touch-icon, and the wordmark links to it. Absent: the wordmark alone. */
  publicUrl?: string | undefined;
  /** The card's rows, top to bottom (heading, paragraph, embed, button…). */
  body: string[];
  /** Why they got it, and how to stop it where they can, a line each, above "camel bots · camelAI". */
  footer: Content[];
}

/** Hides the preheader, and keeps the body's first words from trailing it in the inbox. */
const PREHEADER_FILL = "&#8199;&#847;&zwnj;&nbsp;".repeat(40);

/**
 * Progressive enhancement only: everything works without it (Outlook on Windows; Gmail with a non-Gmail account). Two
 * blocks, so a client that drops one keeps the other: the phones' (plain class rules, which Gmail keeps for Gmail
 * accounts), then dark mode and the rest.
 */
const STYLE = `<style>
body{margin:0!important;padding:0!important;width:100%!important;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
table{border-collapse:collapse;mso-table-lspace:0;mso-table-rspace:0}
img{border:0;outline:none;text-decoration:none;-ms-interpolation-mode:bicubic}
@media only screen and (max-width:480px){
.ce-outer{padding:12px 8px 28px!important}
.ce-pad{padding-left:24px!important;padding-right:24px!important}
.ce-head{padding:18px 24px!important}
.ce-top{height:28px!important;line-height:28px!important}
.ce-h1{font-size:24px!important;line-height:30px!important}
.ce-btn{width:100%!important}
.ce-btn a{display:block!important}
.ce-foot{padding-left:16px!important;padding-right:16px!important}
}
</style>
<style>
:root{color-scheme:light dark;supported-color-schemes:light dark}
a[x-apple-data-detectors]{color:inherit!important;text-decoration:none!important}
@media (prefers-color-scheme:dark){
.ce-canvas{background-color:#1e1f22!important}
.ce-card{background-color:#2b2d31!important;border-color:#3f4147!important}
.ce-embed,.ce-codebox{background-color:#232428!important}
.ce-codebox{border-color:#3f4147!important}
.ce-h{color:#f2f3f5!important}
.ce-text{color:#dbdee1!important}
.ce-muted{color:#b5bac1!important}
.ce-foot,.ce-foot p,.ce-foot .ce-brand{color:#949ba4!important}
.ce-link{color:#949cf7!important}
.ce-quote{border-color:#4e5058!important}
.ce-num{background-color:#3c4270!important;color:#c9cdfb!important}
.ce-pill-offline{background-color:#4a2a2d!important;color:#ffb3b5!important}
.ce-pill-online{background-color:#1f3d2c!important;color:#8ee0ad!important}
.ce-pill-stopped{background-color:#4a3a1a!important;color:#f8d48a!important}
}
</style>`;

/** The whole email: the canvas, the card (blurple band, then `body`), and the footer under it. */
export function userEmail(email: UserEmail): string {
  const home = email.publicUrl ?? null;
  const logo = email.publicUrl ? new URL("/apple-touch-icon.png", email.publicUrl).toString() : null;
  const wordmark = `<span style="${TEXT};font-size:20px;line-height:24px;font-weight:800;letter-spacing:-0.2px;color:#ffffff">camel bots</span>`;
  const mark = logo
    ? `<td width="40" valign="middle" style="width:40px;padding:0 12px 0 0;vertical-align:middle"><a href="${escapeHtml(home!)}" target="_blank" style="display:block;width:40px;height:40px;border-radius:10px;background-color:#4752c4;text-decoration:none"><img src="${escapeHtml(logo)}" width="40" height="40" alt="camel bots" style="display:block;width:40px;height:40px;border:0;border-radius:10px;background-color:#4752c4;${TEXT};font-size:10px;line-height:12px;font-weight:700;color:#ffffff;text-align:center"></a></td>`
    : "";
  const brand = home ? `<a href="${escapeHtml(home)}" target="_blank" style="text-decoration:none;color:#ffffff">${wordmark}</a>` : wordmark;
  const header = `<tr><td class="ce-head" bgcolor="${COLORS.blurple}" style="background-color:${COLORS.blurple};border-radius:7px 7px 0 0;padding:20px 40px"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${mark}<td valign="middle" style="vertical-align:middle">${brand}</td></tr></table></td></tr>`;
  const footer = [...email.footer.map(line => `<p style="margin:0 0 8px;${TEXT};font-size:12px;line-height:18px;color:${COLORS.muted};${WRAP}">${htmlOf(line)}</p>`),
    `<p style="margin:12px 0 0;${TEXT};font-size:12px;line-height:18px;font-weight:700;color:${COLORS.muted}">${home ? `<a href="${escapeHtml(home)}" target="_blank" class="ce-brand" style="color:${COLORS.muted};text-decoration:none">camel bots</a>` : "camel bots"} &middot; camelAI</p>`].join("");

  return `<!doctype html>
<html lang="en" dir="ltr" xmlns="http://www.w3.org/1999/xhtml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="x-apple-disable-message-reformatting">
<meta name="format-detection" content="telephone=no, date=no, address=no, email=no, url=no">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(email.title)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
${STYLE}
</head>
<body class="ce-canvas" style="margin:0;padding:0;width:100%;background-color:${COLORS.canvas}">
<div style="display:none;font-size:1px;line-height:1px;max-height:0;max-width:0;opacity:0;overflow:hidden;mso-hide:all">${escapeHtml(email.preheader)}${PREHEADER_FILL}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="ce-canvas" bgcolor="${COLORS.canvas}" style="width:100%;background-color:${COLORS.canvas}">
<tr><td align="center" class="ce-outer" style="padding:40px 16px 48px">
<!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;margin:0 auto">
<tr><td>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="ce-card" bgcolor="${COLORS.card}" style="width:100%;background-color:${COLORS.card};border:1px solid ${COLORS.border};border-radius:8px;border-collapse:separate">
${header}
<tr><td class="ce-top" style="height:36px;line-height:36px;font-size:0">&nbsp;</td></tr>
${email.body.join("\n")}
<tr><td style="height:16px;line-height:16px;font-size:0">&nbsp;</td></tr>
</table>
</td></tr>
<tr><td class="ce-foot" align="center" style="padding:24px 32px 0;text-align:center">${footer}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}
