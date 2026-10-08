import { useMemo } from "react";
import { diffLines, foldDiff, type DiffLine } from "@/lib/diff";
import { highlightLines, type Token } from "@/lib/highlight";
import { cn } from "@/lib/utils";

function Tokens({ line }: { line: Token[] | undefined }) {
  return <>{line?.map((token, i) => (token.kind ? <span key={i} className={`tok-${token.kind}`}>{token.text}</span> : token.text))}</>;
}

/** Read-only code with line numbers, highlighted. */
export function CodeView({ code }: { code: string }) {
  const lines = useMemo(() => highlightLines(code), [code]);
  return (
    <pre className="min-h-full p-4 font-mono text-[13px] leading-6">
      <code>
        {lines.map((line, index) => (
          <div key={index} className="flex">
            <span aria-hidden className="w-10 shrink-0 pr-4 text-right text-muted-foreground/50 select-none">{index + 1}</span>
            <span className="whitespace-pre"><Tokens line={line} /></span>
          </div>
        ))}
      </code>
    </pre>
  );
}

const SIGN = { same: " ", add: "+", del: "−" } as const;

/**
 * A unified diff of `before` → `after`, highlighted (each side as a whole, so strings and comments that span lines
 * stay right), with long unchanged runs folded.
 */
export function DiffView({ before, after }: { before: string; after: string }) {
  const rows = useMemo(() => foldDiff(diffLines(before, after)), [before, after]);
  const old = useMemo(() => highlightLines(before), [before]);
  const next = useMemo(() => highlightLines(after), [after]);
  if (before === after) return <p className="p-6 text-sm text-muted-foreground">No changes in this file.</p>;
  const tokensOf = (line: DiffLine) => (line.kind === "del" ? old[line.oldLine! - 1] : next[line.newLine! - 1]);
  return (
    <pre className="min-h-full w-max min-w-full py-2 font-mono text-[13px] leading-6">
      <code>
        {rows.map((row, index) =>
          row.kind === "fold" ? (
            <div key={index} className="my-1 border-y border-dashed bg-muted/50 px-4 text-xs leading-7 text-muted-foreground select-none">
              ⋯ {row.count} unchanged {row.count === 1 ? "line" : "lines"}
            </div>
          ) : (
            <div
              key={index}
              className={cn("flex", row.kind === "add" && "bg-success/10", row.kind === "del" && "bg-destructive/10")}
              data-kind={row.kind}
            >
              <span aria-hidden className="w-10 shrink-0 pr-2 text-right text-muted-foreground/50 select-none">{row.oldLine ?? ""}</span>
              <span aria-hidden className="w-10 shrink-0 pr-2 text-right text-muted-foreground/50 select-none">{row.newLine ?? ""}</span>
              <span
                aria-label={row.kind === "add" ? "added" : row.kind === "del" ? "removed" : undefined}
                className={cn("w-5 shrink-0 text-center select-none", row.kind === "add" ? "text-success" : row.kind === "del" ? "text-destructive" : "text-transparent")}
              >
                {SIGN[row.kind]}
              </span>
              <span className="pr-4 whitespace-pre"><Tokens line={tokensOf(row)} /></span>
            </div>
          ),
        )}
      </code>
    </pre>
  );
}
