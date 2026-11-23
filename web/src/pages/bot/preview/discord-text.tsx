import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { createContext, useContext, type ReactNode } from "react";
import { Markdown } from "@/components/markdown";
import { Tip } from "@/components/ui/tooltip";

/**
 * A bot's text in the test channel as Discord shows it (#239): `<t:…>` timestamps in your own time zone (the exact
 * instant and the token on hover), and mentions (`<@…>`, `<@&…>`, `<#…>`) as pills naming the test server's people,
 * roles and channels, and what the bot made. One it doesn't know keeps its id. Code spans stay as written (Markdown
 * hands only the text between them here), and nothing is HTML. A pill pings no one: nothing here reaches Discord.
 */

/** What mentions name, by id (previewNames). */
export const PreviewNames = createContext<ReadonlyMap<string, string>>(new Map());

export type DiscordToken =
  | { kind: "text"; text: string }
  | { kind: "time"; at: number; style: TimeStyle; token: string }
  | { kind: "user" | "role" | "channel"; id: string; name: string | null; token: string };

type TimeStyle = "t" | "T" | "d" | "D" | "f" | "F" | "R";

const TOKEN = /<t:(-?\d{1,13})(?::([tTdDfFR]))?>|<@!?(\d{15,21})>|<@&(\d{15,21})>|<#(\d{15,21})>/g;

/** A piece of text, split into its plain runs and Discord's tokens. */
export function discordTokens(text: string, names: ReadonlyMap<string, string> = new Map()): DiscordToken[] {
  const out: DiscordToken[] = [];
  let last = 0;
  for (const match of text.matchAll(TOKEN)) {
    const [token, seconds, style, user, role, channel] = match;
    const at = seconds !== undefined ? Number(seconds) * 1000 : NaN;
    // A time Date can't hold stays as written.
    if (seconds !== undefined && Number.isNaN(new Date(at).getTime())) continue;
    if (match.index > last) out.push({ kind: "text", text: text.slice(last, match.index) });
    if (seconds !== undefined) out.push({ kind: "time", at, style: (style ?? "f") as TimeStyle, token });
    else {
      const id = (user ?? role ?? channel)!;
      out.push({ kind: user ? "user" : role ? "role" : "channel", id, name: names.get(id) ?? null, token });
    }
    last = match.index + token.length;
  }
  if (last < text.length) out.push({ kind: "text", text: text.slice(last) });
  return out;
}

const DATE: Record<Exclude<TimeStyle, "R">, Intl.DateTimeFormatOptions> = {
  t: { timeStyle: "short" },
  T: { timeStyle: "medium" },
  d: { dateStyle: "short" },
  D: { dateStyle: "long" },
  f: { dateStyle: "long", timeStyle: "short" },
  F: { dateStyle: "full", timeStyle: "short" },
};

const UNITS: Array<[Intl.RelativeTimeFormatUnit, number]> = [["year", 31_536_000_000], ["month", 2_592_000_000], ["day", 86_400_000], ["hour", 3_600_000], ["minute", 60_000], ["second", 1_000]];

/** A timestamp as Discord writes it in `style`, in this browser's time zone (`zone`, for tests). */
export function timeText(at: number, style: TimeStyle, now = Date.now(), zone?: string): string {
  if (style !== "R") return new Intl.DateTimeFormat(undefined, { ...DATE[style], ...(zone ? { timeZone: zone } : {}) }).format(at);
  const gap = at - now;
  const [unit, size] = UNITS.find(([, ms]) => Math.abs(gap) >= ms) ?? UNITS[UNITS.length - 1]!;
  return new Intl.RelativeTimeFormat(undefined, { numeric: "auto" }).format(Math.round(gap / size), unit);
}

/** What a mention shows: the name it has here, else its kind and id. */
function mentionText(token: Extract<DiscordToken, { id: string }>): string {
  if (token.kind === "channel") {
    const thread = token.name && /^thread “(.*)”$/.exec(token.name)?.[1];
    return thread ? `#${thread}` : token.name?.startsWith("#") ? token.name : translateText("#unknown channel {value1}", { value1: String(token.id) });
  }
  if (token.kind === "role") return token.name ? (token.name.startsWith("@") ? token.name : `@${token.name}`) : translateText("@unknown role {value1}", { value1: String(token.id) });
  return token.name ? `@${token.name}` : translateText("@unknown user {value1}", { value1: String(token.id) });
}

function rendered(text: string, names: ReadonlyMap<string, string>, key: string): ReactNode {
  const { t: translateMessage } = useMessageTranslation();
  return discordTokens(text, names).map((token, index) => {
    if (token.kind === "text") return token.text;
    if (token.kind === "time") {
      const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
      return (
        <Tip key={`${key}-${index}`} lazy aloud text={translateMessage("{value1} · shown in your time zone ({value2}) · {value3}", { value1: new Date(token.at).toISOString().replace("T", " ").replace(/\.\d+Z$/, " UTC"), value2: zone, value3: token.token })}>
          <time dateTime={new Date(token.at).toISOString()} className="rounded-[3px] bg-white/10 px-0.5">
            {timeText(token.at, token.style)}
          </time>
        </Tip>
      );
    }
    return (
      <Tip key={`${key}-${index}`} lazy aloud text={token.name ? translateMessage("{value1} · in the test server; nobody is pinged", { value1: token.token }) : translateMessage("{value1} · not one of the test server's", { value1: token.token })}>
        <span className="rounded-[3px] bg-[#5865f2]/30 px-0.5 font-medium text-[#c9cdfb]">
          {mentionText(token)}
        </span>
      </Tip>
    );
  });
}

/** Markdown as a bot's message has it, its timestamps and mentions as Discord shows them. */
export function DiscordMarkdown({ text }: { text: string }) {
  const names = useContext(PreviewNames);
  return <Markdown text={text} plain={(piece, key) => rendered(piece, names, key)} />;
}
