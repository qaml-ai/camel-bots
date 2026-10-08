import { Fragment, type ReactNode } from "react";

/**
 * The little Markdown that bots and the builder use: **bold**, *italic*, `code`, [links](url), line breaks,
 * and (with `blocks`) paragraphs and "- " lists. Rendered as elements, never as HTML.
 */

const INLINE = /(\*\*[^*]+\*\*|\*[^*\s][^*]*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\))/g;

function inline(text: string): ReactNode[] {
  return text.split(INLINE).map((piece, index) => {
    if (piece.startsWith("**") && piece.endsWith("**") && piece.length > 4) return <strong key={index}>{piece.slice(2, -2)}</strong>;
    if (piece.startsWith("`") && piece.endsWith("`") && piece.length > 2)
      return <code key={index} className="rounded bg-muted px-1 py-0.5 font-mono text-[0.85em]">{piece.slice(1, -1)}</code>;
    if (piece.startsWith("[")) {
      const match = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(piece);
      if (match) return <a key={index} href={match[2]} target="_blank" rel="noreferrer" className="text-brand underline-offset-2 hover:underline">{match[1]}</a>;
    }
    if (piece.startsWith("*") && piece.endsWith("*") && piece.length > 2) return <em key={index}>{piece.slice(1, -1)}</em>;
    return <Fragment key={index}>{piece}</Fragment>;
  });
}

function lines(text: string): ReactNode[] {
  return text.split("\n").flatMap((line, index) => (index === 0 ? inline(line) : [<br key={`br${index}`} />, ...inline(line)]));
}

export function Markdown({ text, blocks = false }: { text: string; blocks?: boolean }) {
  if (!blocks) return <>{lines(text)}</>;
  return (
    <>
      {text.split(/\n{2,}/).map((block, index) => {
        const items = block.split("\n");
        if (items.every((item) => /^\s*[-*] /.test(item)))
          return (
            <ul key={index} className="my-2 list-disc space-y-1 pl-5">
              {items.map((item, i) => <li key={i}>{inline(item.replace(/^\s*[-*] /, ""))}</li>)}
            </ul>
          );
        return <p key={index} className="my-2 first:mt-0 last:mb-0">{lines(block)}</p>;
      })}
    </>
  );
}
