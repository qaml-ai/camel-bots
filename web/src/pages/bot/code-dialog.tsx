import { FileCode2 } from "lucide-react";
import { useMemo, useState } from "react";
import type { Bot } from "@/api";
import { useFile, useFiles } from "@/api/queries";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { highlightLines } from "@/lib/highlight";
import { cn } from "@/lib/utils";

function CodeView({ code }: { code: string }) {
  const lines = useMemo(() => highlightLines(code), [code]);
  return (
    <pre className="min-h-full p-4 font-mono text-[13px] leading-6">
      <code>
        {lines.map((line, index) => (
          <div key={index} className="flex">
            <span aria-hidden className="w-10 shrink-0 pr-4 text-right text-muted-foreground/50 select-none">{index + 1}</span>
            <span className="whitespace-pre">
              {line.map((token, i) => (token.kind ? <span key={i} className={`tok-${token.kind}`}>{token.text}</span> : token.text))}
            </span>
          </div>
        ))}
      </code>
    </pre>
  );
}

/** The bot's code as its builder saved it: read-only (changes go through the builder). */
export function CodeDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  const files = useFiles(bot.id, open);
  const [path, setPath] = useState<string | null>(null);
  const selected = path ?? files.data?.find((file) => file.path === "bot.ts")?.path ?? files.data?.[0]?.path ?? null;
  const file = useFile(bot.id, open ? selected : null);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(760px,calc(100dvh-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 p-0 sm:max-w-5xl">
        <DialogHeader className="border-b px-5 py-4 text-left">
          <DialogTitle>Code</DialogTitle>
          <DialogDescription>What your builder saved. Ask it for changes.</DialogDescription>
        </DialogHeader>
        <div className="flex min-h-0 flex-1 flex-col md:flex-row">
          <nav aria-label="Files" className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 md:w-48 md:flex-col md:border-r md:border-b-0">
            {files.isPending ? <Skeleton className="h-8 w-full" /> : null}
            {files.data?.map((entry) => (
              <button
                key={entry.path}
                type="button"
                aria-current={entry.path === selected ? "true" : undefined}
                onClick={() => setPath(entry.path)}
                className={cn("flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground", entry.path === selected && "bg-accent text-foreground")}
              >
                <FileCode2 className="size-4 shrink-0" />
                {entry.path}
              </button>
            ))}
          </nav>
          <div className="relative min-h-0 flex-1 overflow-auto bg-muted/30">
            {file.isPending && selected ? <div className="space-y-2 p-4">{[70, 50, 85, 40].map((width) => <Skeleton key={width} className="h-4" style={{ width: `${width}%` }} />)}</div> : null}
            {file.data !== undefined ? <CodeView code={file.data} /> : null}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
