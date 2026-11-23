import { useI18n as useMessageTranslation } from "@/i18n";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Database } from "lucide-react";
import { useState } from "react";
import { api } from "@/api";
import { errorText } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { Tip } from "@/components/ui/tooltip";
import { askTestData, testDataKey, testDataQueryKey } from "@/lib/test-data";
import { cn } from "@/lib/utils";

import {T, useI18n} from "@/i18n";

/**
 * What the bot saved while you tried it (its test data, apart from the live bot's): its tables, each table's rows, or
 * what a SELECT of yours finds. Reading changes nothing.
 */
export function TestData({ botId, botName, open, onOpenChange }: { botId: string; botName: string; open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const tables = useQuery({ queryKey: testDataKey(botId), queryFn: () => api.previewData(botId), enabled: open });
  const [sql, setSql] = useState("");
  const [asked, setAsked] = useState<string | null>(null);
  // The SQL box is for those who ask for it: a table's rows show without it.
  const [writing, setWriting] = useState(false);
  const result = useQuery({ queryKey: testDataQueryKey(botId, asked), queryFn: () => api.queryPreviewData(botId, asked!), enabled: open && !!asked, retry: false });
  // Each Run reads again, even the same statement: a preview may have changed the data since (#214).
  const ask = (statement: string) => {
    const shown = askTestData(client, botId, statement, asked);
    if (shown) setAsked(shown);
  };
  const show = (statement: string) => {
    setSql(statement);
    ask(statement);
  };
  const running = !!asked && result.isFetching;
  // The SDK's own key-value table (ctx.kv) by what it holds; the bot's own tables by their names.
  const tableName = (name: string) => (name === "kv" ? translateMessage("Saved values") : name);
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-[760px]">
        <DialogHeader>
          <DialogTitle>{translateMessage("What {bot} saved", { bot: botName })}</DialogTitle>
          <DialogDescription>{translateMessage("What {bot} stored while you and camel-builder tested it, like scores or settings. It's kept apart from the live bot's. Looking changes nothing.", { bot: botName })}</DialogDescription>
        </DialogHeader>
        {tables.isPending ? <p className="text-sm text-muted-foreground"><T source={"Loading…"} /></p> : null}
        {tables.error ? <p className="text-sm text-destructive">{errorText(tables.error)}</p> : null}
        {tables.data && !tables.data.tables.length ? <p className="text-sm text-muted-foreground">{translateMessage("Nothing saved yet. When {bot} saves something, it shows here.", { bot: botName })}</p> : null}
        {tables.data?.tables.length ? (
          <ul aria-label={t("Tables")} className="flex flex-wrap gap-2">
            {tables.data.tables.map((table) => (
              <li key={table.name}>
                <Tip text={table.columns.map((column) => `${column.name} ${column.type}`.trim()).join(", ")}>
                  <Button variant="grey" size="sm" onClick={() => show(`select * from "${table.name.replace(/"/g, '""')}" limit 50`)}>
                    <Database aria-hidden />
                    {tableName(table.name)}
                    <span className="text-xs text-muted-foreground tabular-nums">{table.rows}</span>
                  </Button>
                </Tip>
              </li>
            ))}
          </ul>
        ) : null}
        <form
          className={cn("flex flex-col gap-2", !writing && "hidden")}
          onSubmit={(event) => {
            event.preventDefault();
            ask(sql);
          }}
        >
          <Textarea aria-label={t("A SELECT to run on the test data")} value={sql} onChange={(event) => setSql(event.target.value)} rows={2} placeholder={t("select * from notes limit 10")} className="font-mono text-[13px]" />
          <Button type="submit" variant="blurple" size="sm" className="self-end" disabled={!sql.trim()}>{running ? translateMessage("Running…") : translateMessage("Run")}</Button>
        </form>
        {result.error ? <p role="alert" className="text-sm text-destructive">{errorText(result.error)}</p> : null}
        {result.data ? (
          <div className={cn("overflow-x-auto rounded-md border border-input", running && "opacity-60")} aria-busy={running}>
            <table className="w-full text-left text-xs" aria-label={t("Rows")}>
              <thead className="bg-dc-embed">
                <tr>{result.data.columns.map((column) => <th key={column} className="px-2 py-1.5 font-semibold whitespace-nowrap">{column}</th>)}</tr>
              </thead>
              <tbody>
                {result.data.rows.map((row, index) => (
                  <tr key={index} className="border-t border-input">
                    {row.map((value, column) => <td key={column} className={cn("max-w-[320px] truncate px-2 py-1 font-mono", value === null && "text-muted-foreground")}>{value === null ? translateMessage("null") : String(value)}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
            {!result.data.rows.length ? <p className="px-2 py-2 text-xs text-muted-foreground"><T source={"No rows."} /></p> : null}
            {result.data.more ? <p className="px-2 py-2 text-xs text-muted-foreground"><T source={"And"} /> {result.data.more}  <T source={"more rows."} /></p> : null}
          </div>
        ) : null}
        {!writing ? (
          <button type="button" onClick={() => setWriting(true)} className="w-fit justify-self-end rounded-sm text-xs text-muted-foreground underline-offset-2 hover:text-dc-text hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
            <T source={"Search with SQL"} />
          </button>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
