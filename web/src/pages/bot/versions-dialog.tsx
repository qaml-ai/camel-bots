import { useQueries, useQuery } from "@tanstack/react-query";
import { Download, FileCode2, FileMinus2, FilePen, FilePlus2, FileX2, History, RotateCcw } from "lucide-react";
import { useEffect, useState } from "react";
import { api, type Bot, type Version } from "@/api";
import { fileQuery, useFiles, useVersionFiles, useVersions, versionFileQuery } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { diffLines, diffStats } from "@/lib/diff";
import { ago } from "@/lib/time";
import { cn } from "@/lib/utils";
import { CodeView, DiffView } from "./code-view";
import { RollbackDialog } from "./rollback-dialog";

type Mode = "code" | "changes";
type FileStatus = "same" | "changed" | "added" | "removed";

const pickDefault = (paths: string[]) => (paths.includes("bot.ts") ? "bot.ts" : (paths[0] ?? null));

/** Live, or made by a rollback: the small labels a version carries. */
export function VersionTags({ version }: { version: Version }) {
  return (
    <>
      {version.released ? <span className="rounded-full bg-success/15 px-2 py-0.5 text-xs font-medium text-success">Live</span> : null}
      {version.rolledBackFrom !== null ? (
        <span className="inline-flex items-center gap-1 rounded-full bg-muted px-2 py-0.5 text-xs font-medium text-muted-foreground" title={`Rolled back to version ${version.rolledBackFrom}'s code`}>
          <RotateCcw className="size-3" />
          From v{version.rolledBackFrom}
        </span>
      ) : null}
    </>
  );
}

/** "by Ana · 2 hours ago", or just when. */
export const versionMeta = (version: Version) => [version.releasedBy ? `by ${version.releasedBy.name}` : null, ago(version.createdAt)].filter(Boolean).join(" · ");

/**
 * Every published version, and what each one ran: its files read-only, compared with the current code, downloadable as
 * a zip, and a rollback (a new version from its code, after a confirm).
 */
export function VersionsDialog({ bot, open, onOpenChange, initial }: { bot: Bot; open: boolean; onOpenChange: (open: boolean) => void; initial?: number | null }) {
  const versions = useVersions(bot.id);
  const [chosen, setChosen] = useState<number | null>(null);
  useEffect(() => {
    if (open) setChosen(initial ?? null);
  }, [open, initial]);
  const selected = versions.data?.find((version) => version.version === chosen) ?? versions.data?.find((version) => version.released) ?? versions.data?.[0] ?? null;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex h-[min(800px,calc(100dvh-2rem))] max-w-[calc(100%-2rem)] flex-col gap-0 p-0 sm:max-w-6xl">
        <DialogHeader className="border-b px-5 py-4 text-left">
          <DialogTitle>Versions</DialogTitle>
          <DialogDescription>Every publish keeps its code. Look back at any version, download it, or roll back to it.</DialogDescription>
        </DialogHeader>
        {versions.data && !versions.data.length ? (
          <div className="grid flex-1 place-items-center p-8 text-center">
            <div>
              <History className="mx-auto size-8 text-muted-foreground/60" />
              <p className="mt-3 font-medium">No versions yet</p>
              <p className="mt-1 text-sm text-muted-foreground">Each time you publish, a version is saved here, so you can always go back.</p>
            </div>
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col md:flex-row">
            <nav aria-label="Versions" className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 md:w-64 md:flex-col md:overflow-y-auto md:border-r md:border-b-0">
              {versions.isPending ? [0, 1, 2].map((index) => <Skeleton key={index} className="h-14 w-40 shrink-0 md:w-full" />) : null}
              {versions.data?.map((version) => (
                <button
                  key={version.version}
                  type="button"
                  aria-current={version.version === selected?.version ? "true" : undefined}
                  onClick={() => setChosen(version.version)}
                  className={cn("shrink-0 rounded-lg px-3 py-2 text-left hover:bg-accent md:w-full", version.version === selected?.version && "bg-accent")}
                >
                  <span className="flex items-center gap-2 text-sm font-medium whitespace-nowrap">
                    Version {version.version}
                    <VersionTags version={version} />
                  </span>
                  <span className="mt-0.5 hidden truncate text-xs text-muted-foreground md:block">
                    {version.hasSources ? versionMeta(version) : `${ago(version.createdAt)} · source not recorded`}
                  </span>
                </button>
              ))}
            </nav>
            {selected ? <VersionDetail key={selected.version} bot={bot} version={selected} onRolledBack={setChosen} /> : <div className="flex-1" />}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function VersionDetail({ bot, version, onRolledBack }: { bot: Bot; version: Version; onRolledBack: (version: number) => void }) {
  const [mode, setMode] = useState<Mode>("code");
  const [rolling, setRolling] = useState(false);
  const commands = version.manifest.commands.map((command) => `/${command}`).join(", ");

  return (
    <section aria-label={`Version ${version.version}`} className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-b px-4 py-3">
        <div className="min-w-0 flex-1">
          <h3 className="flex items-center gap-2 font-semibold">
            Version {version.version}
            <VersionTags version={version} />
          </h3>
          <p className="mt-0.5 truncate text-sm text-muted-foreground">
            {versionMeta(version)} · {commands || "No commands"}
          </p>
        </div>
        {version.hasSources ? (
          <div className="flex flex-wrap items-center gap-2">
            <div role="radiogroup" aria-label="Show" className="flex rounded-lg bg-muted p-0.5">
              {(["code", "changes"] as const).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={mode === value}
                  onClick={() => setMode(value)}
                  className={cn("rounded-md px-3 py-1 text-sm font-medium whitespace-nowrap text-muted-foreground transition-colors hover:text-foreground", mode === value && "bg-background text-foreground shadow-sm")}
                >
                  {value === "code" ? "Code" : "Changes since"}
                </button>
              ))}
            </div>
            <Button asChild variant="outline" size="sm" className="gap-2">
              <a href={api.versionDownloadUrl(bot.id, version.version)} download={`${bot.name}-v${version.version}.zip`}>
                <Download className="size-4" />
                Download
              </a>
            </Button>
            {!version.released ? (
              <Button size="sm" className="gap-2" onClick={() => setRolling(true)}>
                <RotateCcw className="size-4" />
                Roll back to v{version.version}
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
      {version.hasSources ? (
        mode === "code" ? <VersionCode bot={bot} version={version} /> : <VersionChanges bot={bot} version={version} />
      ) : (
        <div className="grid flex-1 place-items-center p-8 text-center">
          <div className="max-w-sm">
            <FileX2 className="mx-auto size-8 text-muted-foreground/60" />
            <p className="mt-3 font-medium">Source not recorded</p>
            <p className="mt-1 text-sm text-muted-foreground">
              Version {version.version} was published before camel bots kept each version's code, so it can't be viewed, downloaded or rolled back to. Newer versions can.
            </p>
          </div>
        </div>
      )}
      <RollbackDialog bot={bot} version={rolling ? version : null} onOpenChange={(open) => !open && setRolling(false)} onDone={(released) => onRolledBack(released.version)} />
    </section>
  );
}

type Entry = { path: string; status?: FileStatus; stats?: { added: number; removed: number } };

function FileNav({ entries, selected, onSelect }: { entries: Entry[]; selected: string | null; onSelect: (path: string) => void }) {
  const icons = { same: FileCode2, changed: FilePen, added: FilePlus2, removed: FileMinus2 } as const;
  const tones = { same: "", changed: "text-warning", added: "text-success", removed: "text-destructive" } as const;
  return (
    <nav aria-label="Files" className="flex shrink-0 gap-1 overflow-x-auto border-b p-2 md:w-56 md:flex-col md:overflow-y-auto md:border-r md:border-b-0">
      {entries.map(({ path, status = "same", stats }) => {
        const Icon = icons[status];
        return (
          <button
            key={path}
            type="button"
            aria-current={path === selected ? "true" : undefined}
            onClick={() => onSelect(path)}
            className={cn("flex items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-sm whitespace-nowrap text-muted-foreground hover:bg-accent hover:text-foreground", path === selected && "bg-accent text-foreground")}
          >
            <Icon className={cn("size-4 shrink-0", tones[status])} aria-label={status === "same" ? undefined : status} />
            <span className={cn("min-w-0 truncate", status === "removed" && "line-through decoration-muted-foreground/50")}>{path}</span>
            {stats && (stats.added || stats.removed) ? (
              <span className="ml-auto pl-2 text-xs tabular-nums">
                {stats.added ? <span className="text-success">+{stats.added}</span> : null}
                {stats.added && stats.removed ? " " : null}
                {stats.removed ? <span className="text-destructive">−{stats.removed}</span> : null}
              </span>
            ) : null}
          </button>
        );
      })}
    </nav>
  );
}

const Loading = () => <div className="flex-1 space-y-2 p-4">{[70, 50, 85, 40].map((width) => <Skeleton key={width} className="h-4" style={{ width: `${width}%` }} />)}</div>;

/** The version's files, read-only. */
function VersionCode({ bot, version }: { bot: Bot; version: Version }) {
  const files = useVersionFiles(bot.id, version.version);
  const [path, setPath] = useState<string | null>(null);
  const selected = path ?? pickDefault(files.data?.map((file) => file.path) ?? []);
  const file = useQuery({ ...versionFileQuery(bot.id, version.version, selected ?? ""), enabled: !!selected });
  return (
    <div className="flex min-h-0 flex-1 flex-col md:flex-row">
      {files.isPending ? <div className="p-2 md:w-56"><Skeleton className="h-8 w-full" /></div> : <FileNav entries={files.data?.map((entry) => ({ path: entry.path })) ?? []} selected={selected} onSelect={setPath} />}
      <div className="relative min-h-0 flex-1 overflow-auto bg-muted/30">
        {files.isError ? <p className="p-6 text-sm text-destructive">{files.error.message}</p> : null}
        {file.isPending && selected ? <Loading /> : null}
        {file.data !== undefined ? <CodeView code={file.data} /> : null}
      </div>
    </div>
  );
}

/** What changed from the version to the current code, file by file. */
function VersionChanges({ bot, version }: { bot: Bot; version: Version }) {
  const then = useVersionFiles(bot.id, version.version);
  const now = useFiles(bot.id);
  const thenPaths = then.data?.map((file) => file.path) ?? [];
  const nowPaths = now.data?.map((file) => file.path) ?? [];
  const thenContents = useQueries({ queries: thenPaths.map((path) => versionFileQuery(bot.id, version.version, path)) });
  const nowContents = useQueries({ queries: nowPaths.map((path) => fileQuery(bot.id, path)) });
  const [path, setPath] = useState<string | null>(null);
  if (!then.data || !now.data || [...thenContents, ...nowContents].some((query) => query.data === undefined)) return <Loading />;

  const before = new Map(thenPaths.map((file, index) => [file, thenContents[index].data!]));
  const after = new Map(nowPaths.map((file, index) => [file, nowContents[index].data!]));
  const order: Record<FileStatus, number> = { changed: 0, added: 1, removed: 2, same: 3 };
  const entries = [...new Set([...before.keys(), ...after.keys()])]
    .map((file) => {
      const [a, b] = [before.get(file), after.get(file)];
      const status: FileStatus = a === undefined ? "added" : b === undefined ? "removed" : a === b ? "same" : "changed";
      return { path: file, status, before: a ?? "", after: b ?? "", stats: diffStats(diffLines(a ?? "", b ?? "")) };
    })
    .sort((x, y) => order[x.status] - order[y.status] || x.path.localeCompare(y.path));
  const changed = entries.filter((entry) => entry.status !== "same");
  const selected = entries.find((entry) => entry.path === path) ?? changed[0] ?? entries.find((entry) => entry.path === "bot.ts") ?? entries[0];
  const totals = changed.reduce((sum, entry) => ({ added: sum.added + entry.stats.added, removed: sum.removed + entry.stats.removed }), { added: 0, removed: 0 });

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="border-b px-4 py-2 text-xs text-muted-foreground">
        {changed.length ? (
          <>
            Your current code changed {changed.length} {changed.length === 1 ? "file" : "files"} since version {version.version}:{" "}
            <span className="text-success tabular-nums">+{totals.added}</span> <span className="text-destructive tabular-nums">−{totals.removed}</span> lines.
          </>
        ) : (
          <>Your current code is the same as version {version.version}.</>
        )}
      </p>
      <div className="flex min-h-0 flex-1 flex-col md:flex-row">
        <FileNav entries={entries} selected={selected?.path ?? null} onSelect={setPath} />
        <div className="relative min-h-0 flex-1 overflow-auto bg-muted/30">{selected ? (selected.status === "same" ? <CodeView code={selected.after} /> : <DiffView before={selected.before} after={selected.after} />) : null}</div>
      </div>
    </div>
  );
}
