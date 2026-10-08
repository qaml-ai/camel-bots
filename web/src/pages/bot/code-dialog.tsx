import { useMutation, useQueryClient } from "@tanstack/react-query";
import { FileCode2, Loader2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, invalidateDraft, keys, useFile, useFiles } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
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

/** The bot's code, read-only unless you turn on editing. */
export function CodeDialog({ bot, open, onOpenChange }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void }) {
  const files = useFiles(bot.id, open);
  const [path, setPath] = useState<string | null>(null);
  const selected = path ?? files.data?.find((file) => file.path === "bot.ts")?.path ?? files.data?.[0]?.path ?? null;
  const file = useFile(bot.id, open ? selected : null);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const client = useQueryClient();
  useEffect(() => setDraft(file.data ?? ""), [file.data]);
  const dirty = editing && draft !== (file.data ?? "");

  const save = useMutation({
    mutationFn: () => api.saveFile(bot.id, selected!, draft),
    onSuccess: async () => {
      client.setQueryData(keys.file(bot.id, selected!), draft);
      invalidateDraft(client, bot.id);
      const check = await api.check(bot.id).catch(() => null);
      if (check && !check.ok) toast.warning(`Saved, but there's a problem: ${check.problems[0]?.message ?? "check your code"}`);
      else toast.success(`Saved ${selected}`);
    },
    onError: (error) => toast.error(errorText(error)),
  });

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(760px,calc(100dvh-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 p-0 sm:max-w-5xl">
        <DialogHeader className="border-b px-5 py-4 text-left">
          <DialogTitle>Code</DialogTitle>
          <DialogDescription>What your builder wrote. Ask it for changes, or turn on editing.</DialogDescription>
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
            {file.data !== undefined && !editing ? <CodeView code={file.data} /> : null}
            {file.data !== undefined && editing ? (
              <textarea
                aria-label={`Edit ${selected}`}
                value={draft}
                onChange={(event) => setDraft(event.target.value)}
                spellCheck={false}
                className="block h-full min-h-full w-full resize-none bg-transparent p-4 font-mono text-[13px] leading-6 outline-none"
              />
            ) : null}
          </div>
        </div>
        <div className="flex items-center gap-3 border-t px-5 py-3">
          <Switch id="edit-code" checked={editing} onCheckedChange={setEditing} />
          <Label htmlFor="edit-code" className="font-normal">Edit</Label>
          <div className="flex-1" />
          {editing ? (
            <>
              <Button variant="ghost" disabled={!dirty} onClick={() => setDraft(file.data ?? "")}>Discard</Button>
              <Button disabled={!dirty || save.isPending} onClick={() => save.mutate()}>
                {save.isPending ? <Loader2 className="animate-spin" /> : null}
                Save
              </Button>
            </>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
