import { translate as translateText } from "@/i18n";
/**
 * What the server puts before the person's own words in their message to camel-builder (src/api/builder.ts `lead`): the
 * camel team's messages to them (`<team-message id="…">…</team-message>`, src/api/team-messages.ts), bots they deleted on
 * their pages (`<deleted-bots>…</deleted-bots>`, once), what is new in the bot SDK since camel-builder last read it
 * (`<sdk-changed>…</sdk-changed>`, src/api/sdk-version.ts, once a version), problems with their
 * bots (`<app-news>…</app-news>`, src/ops/owner-notices.ts), what they tried in their bots' test channels since their
 * last message (`<preview-news>…</preview-news>`, src/app/preview-runs.ts), their bots whose saved code isn't live
 * (`<unpublished>…</unpublished>`), which hello DM card a reply is to (`<hello-card>…</hello-card>`, src/api/first-users.ts
 * `cardNote`), that they managed no server when they signed up (`<no-server>…</no-server>`, once), and, for a DM
 * to camelBot, how it came and the bots in the picture (`<dm>…</dm>`, src/app/builder-dm.ts `dmBlock`). The chat
 * shows the team's messages as the team's, before the person's words, and the news folded away under them; the rest is
 * camel-builder's alone, hidden by its shape (src/shared/lead-block.ts). After their words, the files they attached
 * (`<attached>…</attached>`, src/shared/attached.ts), which the chat shows as files.
 */
import { readTemplateStartBlock, type TemplateStartCard } from "@shared/template-starts";
import { splitAttached } from "@shared/attached";
import { LEAD_BLOCK } from "@shared/lead-block";
const NEWS = /^<preview-news>\n([\s\S]*?)\n<\/preview-news>(?:\n\n|$)/;
/** A team message's block: its id, a line for camel-builder, and the message as JSON on its last line. */
const TEAM = /^<team-message id="([^"\n]+)">\n[^\n]*\n([^\n]*)\n<\/team-message>(?:\n\n|$)/;

export interface TeamNote {
  id: string;
  text: string;
  report: { id: string; summary: string } | null;
}

export function splitPreviewNews(message: string): { templateStart?: TemplateStartCard; team: TeamNote[]; news: string | null; text: string; files: Array<{ path: string; name: string; contentType: string }> } {
  const { text, files } = splitAttached(message);
  const team: TeamNote[] = [];
  let news: string | null = null;
  let templateStart: TemplateStartCard | undefined;
  let rest = text;
  // The server's blocks, each at the very front in turn, whatever their order.
  for (;;) {
    const start = readTemplateStartBlock(rest);
    if (start) {
      templateStart = start.card;
      rest = rest.slice(start.length);
      continue;
    }
    const teamBlock: RegExpExecArray | null = TEAM.exec(rest);
    const note = teamBlock && teamNote(teamBlock[1], teamBlock[2]);
    if (teamBlock && note) {
      team.push(note);
      rest = rest.slice(teamBlock[0].length);
      continue;
    }
    const newsBlock: RegExpExecArray | null = news === null ? NEWS.exec(rest) : null;
    if (newsBlock) {
      news = newsBlock[1];
      rest = rest.slice(newsBlock[0].length);
      continue;
    }
    const hidden: RegExpExecArray | null = LEAD_BLOCK.exec(rest);
    if (!hidden) break;
    rest = rest.slice(hidden[0].length);
  }
  return { team, news, text: rest, files, ...(templateStart ? { templateStart } : {}) };
}

/**
 * A person's message as the chat shows it. Only the server's copy holds blocks: one on its way, or refused, is what
 * they typed, which it hasn't made safe yet (ownWords).
 */
export function splitUserMessage(message: { text: string; status: string }): ReturnType<typeof splitPreviewNews> {
  return message.status === "sent" ? splitPreviewNews(message.text) : { team: [], news: null, text: message.text, files: [] };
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
  return [translateText("<team-message id=\"{value1}\">", { value1: String(note.id) }), "The camel-bots team sent the person this message.", data, "</team-message>"].join("\n");
}
