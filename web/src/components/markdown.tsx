import { canParseUrl } from "@shared/url";
import { translate as translateText } from "@/i18n";
import { Fragment, type ReactNode } from "react";

/**
 * The little Markdown that bots and the builder use: **bold**, *italic*, `code`, [links](url), line breaks,
 * and (with `blocks`) paragraphs and "- " lists. Rendered as elements, never as HTML. `plain` renders the text between
 * them and inside bold and italic, never code (to show @mentions as pills, say).
 */

type Plain = (text: string, key: string) => ReactNode;
type Link = (href: string, label: string, key: string) => ReactNode | null;
export const markdownLinkClass = "text-dc-link underline-offset-2 hover:underline";

// A link's address may sit in angle brackets, as Discord writes one that shows no preview: [words](<https://…>).
const INLINE = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|`[^`]+`|\[[^\]]+\]\(<?https?:\/\/[^)\s<>]+>?\))/gi;

function inline(text: string, plain?: Plain, link?: Link, at = ""): ReactNode[] {
  return text.split(INLINE).map((piece, index) => {
    if (piece.startsWith("**") && piece.endsWith("**") && piece.length > 4) return <strong key={index}>{plain ? plain(piece.slice(2, -2), `${at}-${index}`) : piece.slice(2, -2)}</strong>;
    if (piece.startsWith("`") && piece.endsWith("`") && piece.length > 2)
      return <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{piece.slice(1, -1)}</code>;
    if (piece.startsWith("[")) {
      const match = /^\[([^\]]+)\]\(<?(https?:\/\/[^)\s<>]+)>?\)$/i.exec(piece);
      if (match && canParseUrl(match[2])) return link?.(match[2], match[1], `${at}-${index}`) ??
        <a key={index} href={match[2]} target="_blank" rel="noreferrer" className={markdownLinkClass}>{match[1]}</a>;
    }
    if (piece.startsWith("*") && piece.endsWith("*") && piece.length > 2) return <em key={index}>{plain ? plain(piece.slice(1, -1), `${at}-${index}`) : piece.slice(1, -1)}</em>;
    return <Fragment key={index}>{plain ? plain(piece, `${at}-${index}`) : piece}</Fragment>;
  });
}

function lines(text: string, plain?: Plain, link?: Link, at = ""): ReactNode[] {
  return text.split("\n").flatMap((line, index) => (index === 0 ? inline(line, plain, link, `${at}l0`) : [<br key={`br${index}`} />, ...inline(line, plain, link, `${at}l${index}`)]));
}

export function Markdown({ text, blocks = false, plain, link }: { text: string; blocks?: boolean; plain?: Plain; link?: Link }) {
  if (!blocks) return <>{lines(text, plain, link)}</>;
  return (
    <>
      {text.split(/\n{2,}/).map((block, index) => {
        const items = block.split("\n");
        if (items.every((item) => /^\s*[-*] /.test(item)))
          return (
            <ul key={index} className="my-2 list-disc space-y-1 pl-5">
              {items.map((item, i) => <li key={i}>{inline(item.replace(/^\s*[-*] /, ""), plain, link, translateText("b{value1}i{value2}", { value1: String(index), value2: String(i) }))}</li>)}
            </ul>
          );
        return <p key={index} className="my-2 first:mt-0 last:mb-0">{lines(block, plain, link, `b${index}`)}</p>;
      })}
    </>
  );
}
