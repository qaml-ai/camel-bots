// The staff log (with a Staff log channel set): starts, ends with the entry list as a file, skips, warnings about new
// winners, redraws, claims and cancels. Names, not mentions, so winners aren't pinged twice. The words are LOG in
// config.ts.
import type { Ctx } from "camel-bots";
import { escapeMarkdown, formatDuration, roleMention, type PostResult } from "../core/index.ts";
import { CSV_ROWS, LATE_NOTE_MS, LOG, NEW_ACCOUNT_WARN_MS, NEW_MEMBER_WARN_MS } from "./config.ts";
import type { GiveawaySettings, GiveawaysCore } from "./settings.ts";
import { entryRows, type Giveaway, type Winner } from "./store.ts";
import { accountMadeAt } from "./rules.ts";
import { current, lengthWords } from "./views.ts";

type File = { name: string; data: Uint8Array; contentType: string };

/** Post to the staff log: null when the server has none. */
export async function staffLog(core: GiveawaysCore, guild: string, s: GiveawaySettings, lines: readonly string[], file?: File): Promise<PostResult | null> {
  if (!s.logChannel || !lines.length) return null;
  return core.post({ guild, channel: s.logChannel, purpose: "log" }, { content: lines.join("\n"), ...(file ? { files: [file] } : {}) });
}

const name = (w: Winner) => escapeMarkdown(w.name || `…${w.user_id.slice(-4)}`);

/** Why someone drawn was skipped, or a winner kept unchecked. */
function skipLine(g: Giveaway, w: Winner): string | null {
  if (w.status === "skipped") {
    if (w.reason === "left") return LOG.skippedLeft(name(w));
    if (w.reason === "role") return LOG.skippedRole(name(w), roleMention(g.role_id ?? ""));
    if (w.reason === "blocked") return LOG.skippedBlocked(name(w));
    if (w.reason === "level") return LOG.skippedLevel(name(w), g.level);
    return LOG.skippedNew(name(w));
  }
  return w.reason === "unchecked" ? LOG.unchecked(name(w)) : null;
}

/** ⚠️ for a winner whose account is under 30 days old, or who joined the server under a day ago. */
function newWinnerLine(g: Giveaway, w: Winner, now: number): string | null {
  const account = now - accountMadeAt(w.user_id);
  const joined = w.joined_at === null ? Infinity : now - w.joined_at;
  if (account >= NEW_ACCOUNT_WARN_MS && joined >= NEW_MEMBER_WARN_MS) return null;
  return LOG.newWinner(name(w), g.number, account < NEW_ACCOUNT_WARN_MS ? lengthWords(account) : null, joined < NEW_MEMBER_WARN_MS ? lengthWords(joined) : null);
}

/** A round's lines: round 1's end (with the late note), or a redraw's; then skips and new-winner warnings. */
export function roundLines(g: Giveaway, s: GiveawaySettings, winners: readonly Winner[], now: number): string[] {
  const drawn = winners.filter(w => w.round === g.round);
  const news = drawn.filter(w => w.status === "won" || w.status === "claimed");
  const lines: string[] = [];
  if (g.round === 1) {
    lines.push(LOG.ended(g.number, g.entries, current(winners).map(name)));
    if (g.entries > CSV_ROWS) lines.push(LOG.firstOf(CSV_ROWS, g.entries));
    if (g.late_ms > LATE_NOTE_MS) lines.push(LOG.late(g.number, formatDuration(g.late_ms)));
  } else {
    const olds = winners.filter(w => w.out_round === g.round);
    if (olds[0]?.status === "replaced") lines.push(LOG.redrew(escapeMarkdown(g.round_by), g.number, news.map(name), olds.map(name)));
    else if (news.length) lines.push(LOG.unclaimed(olds.map(name), g.number, lengthWords(s.claimTime), news.map(name)));
    else lines.push(LOG.nobodyLeft(olds.map(name), g.number));
  }
  for (const w of drawn) {
    const line = skipLine(g, w);
    if (line) lines.push(line);
  }
  if (g.role_id && !news.length && drawn.some(w => w.reason === "role")) lines.push(LOG.roleGone(roleMention(g.role_id)));
  for (const w of news) {
    const line = newWinnerLine(g, w, now);
    if (line) lines.push(line);
  }
  return lines;
}

/** `giveaway-12-entries.csv`: user id, name, entries, when they entered; the first CSV_ROWS of them. */
export async function entriesFile(ctx: Ctx, g: Giveaway): Promise<File> {
  const rows = await entryRows(ctx, g.guild_id, g.number, CSV_ROWS);
  const cell = (text: string) => (/[",\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text);
  const lines = ["user id,name,entries,entered at", ...rows.map(row => [row.user_id, cell(row.name), row.tickets, new Date(row.entered_at).toISOString()].join(","))];
  return { name: `giveaway-${g.number}-entries.csv`, data: utf8(`${lines.join("\n")}\n`), contentType: "text/csv" };
}

/** Text as UTF-8 bytes (bot code has no TextEncoder). */
function utf8(text: string): Uint8Array {
  const bytes: number[] = [];
  for (const char of text) {
    const code = char.codePointAt(0)!;
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else bytes.push(0xf0 | (code >> 18), 0x80 | ((code >> 12) & 63), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
  }
  return new Uint8Array(bytes);
}
