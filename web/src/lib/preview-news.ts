/**
 * What the server puts before the person's own words in their message to camel-builder: the camel team's messages to
 * them (`<team-message id="…">…</team-message>`, src/api/team-messages.ts), then what they tried in their bots' test
 * channels since their last message (`<preview-news>…</preview-news>`, src/app/preview-runs.ts). The chat shows the
 * team's messages as the team's, before the person's words, and the news folded away under them. After their words, the
 * files they attached (`<attached>…</attached>`, src/shared/attached.ts), which the chat shows as files.
 */
import { splitAttached } from "@shared/attached";
const NEWS = /^<preview-news>\n([\s\S]*?)\n<\/preview-news>(?:\n\n|$)/;
/** A team message's block: its id, a line for camel-builder, and the message as JSON on its last line. */
const TEAM = /^<team-message id="([^"\n]+)">\n[^\n]*\n([^\n]*)\n<\/team-message>(?:\n\n|$)/;

export interface TeamNote {
  id: string;
  text: string;
  report: { id: string; summary: string } | null;
}

export function splitPreviewNews(message: string): { team: TeamNote[]; news: string | null; text: string; files: Array<{ path: string; name: string; contentType: string }> } {
  const { text, files } = splitAttached(message);
  const team: TeamNote[] = [];
  let rest = text;
  for (let match = TEAM.exec(rest); match; match = TEAM.exec(rest)) {
    const note = teamNote(match[1], match[2]);
    if (!note) break;
    team.push(note);
    rest = rest.slice(match[0].length);
  }
  const match = NEWS.exec(rest);
  return match ? { team, news: match[1], text: rest.slice(match[0].length), files } : { team, news: null, text: rest, files };
}

function teamNote(id: string, json: string): TeamNote | null {
  try {
    const data = JSON.parse(json) as { text?: unknown; about?: { report?: unknown; summary?: unknown } | null };
    if (typeof data.text !== "string") return null;
    const about = data.about;
    return { id, text: data.text, report: about && typeof about.report === "string" ? { id: about.report, summary: String(about.summary ?? "") } : null };
  } catch {
    return null;
  }
}

/** A team message as the server puts it before a message (src/api/team-messages.ts teamMessageBlock): mock mode's. */
export function teamMessageBlock(note: TeamNote): string {
  const data = JSON.stringify({ from: "camel team", about: note.report ? { report: note.report.id, summary: note.report.summary } : null, text: note.text }).replace(/</g, "\\u003c");
  return [`<team-message id="${note.id}">`, "The camel-bots team sent the person this message.", data, "</team-message>"].join("\n");
}
