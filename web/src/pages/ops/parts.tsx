import type { UseQueryResult } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, ChevronRight, CircleAlert } from "lucide-react";
import { Fragment, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { ApiError } from "@/api";
import { appStatus, count, nextSort, sortRows, type Sort } from "@/lib/ops";
import { cn } from "@/lib/utils";

/** The team's dashboard's shared parts: cards, section heads, empty states, the range picker and the tables. */

/** A tool's query key: the page's Refresh refetches every ["ops", ...] query. */
export const opsKey = (tool: string, arg?: number | string) => ["ops", tool, arg ?? null] as const;
/** Kept a minute, so moving between tabs reads nothing again; not retried on 403 (the main client retries only 5xx). */
export const OPS_OPTIONS = { staleTime: 60_000 } as const;

/** Whether a tool's error is the server not having it yet (404): an API older than the page. */
export const toolMissing = (error: unknown) => error instanceof ApiError && error.status === 404;

/**
 * Keyboard focus only, with room around it. No outline-none: it sets Tailwind's outline style to none, and outline-2
 * draws in that style (no ring).
 */
export const FOCUS = "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";

/** A tab's section: a heading and one line under it. */
export function SectionHead({ title, children, tools }: { title: string; children?: ReactNode; tools?: ReactNode }) {
  return (
    <div className="mt-3 flex flex-wrap items-end justify-between gap-x-4 gap-y-2 first:mt-0">
      <div className="min-w-0">
        <h2 className="text-[17px] font-semibold text-dc-strong">{title}</h2>
        {children ? <p className="mt-0.5 text-[13px] text-muted-foreground">{children}</p> : null}
      </div>
      {tools}
    </div>
  );
}

/** What a card shows while its data is empty or still filling: plain words on what will appear, and when. */
export function Empty({ children }: { children: ReactNode }) {
  return <p className="flex min-h-20 items-center text-sm text-muted-foreground">{children}</p>;
}

/** A small muted line under a chart. */
export function Hint({ children }: { children: ReactNode }) {
  return <p className="mt-2 text-xs text-muted-foreground">{children}</p>;
}

/**
 * A card's note, cut to one line when it is longer: an ellipsis, then More, which shows it whole (Less, after its end,
 * cuts it again). Cut mid-word, not at the last whole word (as line-clamp does), so More is right after the ellipsis.
 * Longer is measured, and again whenever its width or text changes: kept to a line, its text is wider than the line.
 * More is left out while measuring, so a note that fits the line alone shows whole, no button. The cut is only drawn:
 * screen readers read the whole note.
 */
function Note({ children }: { children: ReactNode }) {
  const id = useId();
  const box = useRef<HTMLDivElement>(null);
  const text = useRef<HTMLParagraphElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [long, setLong] = useState(false);
  useLayoutEffect(() => {
    if (open) return;
    const check = () => {
      const note = text.current!, more = button.current;
      if (more) more.style.display = "none";
      setLong(note.scrollWidth > note.clientWidth + 1);
      if (more) more.style.display = "";
    };
    check();
    const observer = new ResizeObserver(check);
    observer.observe(box.current!);
    return () => observer.disconnect();
  }, [open, children]);
  return (
    <div ref={box} className={cn("mt-0.5 mb-3 max-w-[70ch] text-xs text-muted-foreground", !open && "flex items-baseline gap-1")}>
      <p ref={text} id={id} className={open ? "inline" : "min-w-0 truncate"}>{children}</p>
      {long ? (
        <button
          ref={button}
          type="button"
          aria-expanded={open}
          aria-controls={id}
          onClick={() => setOpen(!open)}
          className={cn("shrink-0 cursor-pointer rounded font-medium hover:text-foreground", open && "ml-1", FOCUS)}
        >
          {open ? "Less" : "More"}
        </button>
      ) : null}
    </div>
  );
}

/**
 * A card: its title (the region's name), a figure beside it, a note saying what it counts, and its content once every
 * query it reads has answered (placeholders until then; one that failed says so, with Try again). A tool the server
 * doesn't have yet (404: a page newer than its API, a half-done deploy) is no failure: the card says it shows once
 * the server is updated. With `paired`, in a grid of two columns (from lg), its title and note, then its content, share
 * two rows with the paired card beside it (a subgrid), so their charts start at the same height whatever their notes
 * (a note opened in full moves both down).
 */
export function Card({ title, note, query, tools, figure, className, id, paired, children }: {
  title: string; note?: ReactNode; query?: UseQueryResult | UseQueryResult[]; tools?: ReactNode; figure?: ReactNode; className?: string; id?: string; paired?: boolean;
  children: ReactNode;
}) {
  const queries = query ? (Array.isArray(query) ? query : [query]) : [];
  const missing = queries.some((entry) => toolMissing(entry.error));
  const failed = queries.find((entry) => entry.isError);
  const content = missing ? (
    <Empty>Shows once the server is updated: this needs a newer release than the one running.</Empty>
  ) : failed ? (
    <div role="alert" className="flex min-h-28 flex-col items-center justify-center gap-2 text-sm text-muted-foreground">
      <span className="flex items-center gap-1.5">
        <CircleAlert className="size-4 text-dc-red-text" />
        Failed to load
      </span>
      <Button variant="grey" size="sm" onClick={() => void failed.refetch()}>Try again</Button>
    </div>
  ) : queries.some((entry) => entry.isPending) ? (
    <Skeleton aria-busy="true" aria-label="Loading" className="h-40 w-full" />
  ) : (
    children
  );
  const head = (
    <>
      <div className="flex flex-wrap items-start justify-between gap-x-3 gap-y-2">
        <h3 className="text-[15px] font-semibold text-dc-strong">{title}</h3>
        {/* A long figure wraps under the title on a phone rather than run past the card. */}
        {figure ? <span className="min-w-0 text-xs text-muted-foreground tabular-nums sm:whitespace-nowrap">{figure}</span> : null}
        {tools}
      </div>
      {note ? <Note>{note}</Note> : <div className="mb-3" />}
    </>
  );
  return (
    <section aria-label={title} id={id} className={cn("min-w-0 rounded-xl border bg-card p-4", paired && "lg:row-span-2 lg:grid lg:grid-rows-subgrid lg:gap-y-0", className)}>
      {/* Paired: two rows shared with the card beside it, its title and note, then its content (neither wider than the
          card: a cut note's whole line would widen it). */}
      {paired ? <div className="min-w-0">{head}</div> : head}
      {paired ? <div className="min-w-0">{content}</div> : content}
    </section>
  );
}

/** A card's figure: a number in bold, then what it is. */
export function Figure({ value, children }: { value: ReactNode; children: ReactNode }) {
  return (
    <>
      <b className="mr-1 text-[15px] font-semibold text-dc-strong">{value}</b>
      {children}
    </>
  );
}

/** A few buttons of which one is on (a range). */
export function Choice<T extends number | string>({ label, options, value, onChange }: { label: string; options: Array<{ value: T; label: string }>; value: T; onChange: (value: T) => void }) {
  return (
    <div role="group" aria-label={label} className="flex flex-wrap rounded-md border border-input p-0.5 text-xs">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
          className={cn("rounded px-2 py-0.5 whitespace-nowrap text-muted-foreground hover:text-foreground aria-pressed:bg-secondary aria-pressed:text-dc-strong", FOCUS)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A labelled switch, as the tables' "Show team accounts". */
export function Toggle({ id, label, checked, onChange }: { id: string; label: string; checked: boolean; onChange: (checked: boolean) => void }) {
  return (
    <label htmlFor={id} className="flex items-center gap-2 text-xs text-muted-foreground">
      <Switch id={id} checked={checked} onCheckedChange={onChange} />
      {label}
    </label>
  );
}

export function Pill({ children, tone }: { children: ReactNode; tone?: "ok" | "bad" | "team" }) {
  return (
    <span className={cn("ml-1 inline-block rounded-full border px-1.5 align-[1px] text-[11px] leading-[18px] whitespace-nowrap", tone === "ok" && "text-success", tone === "bad" && "text-dc-red-text", tone === "team" && "text-muted-foreground")}>
      {children}
    </span>
  );
}
/** A person's own Discord apps: each name, and its status in words, a fix needed in red. */
export function AppPills({ apps }: { apps: Array<{ name: string; status: string }> }) {
  return (
    <span className="inline-flex flex-wrap gap-1">
      {apps.map((app) => {
        const status = appStatus(app.status);
        return (
          <span key={app.name} className="inline-flex items-center gap-1 whitespace-nowrap">
            {app.name}
            <Pill tone={status.tone}>{status.label}</Pill>
          </span>
        );
      })}
    </span>
  );
}
export const failedCell = (value: number) => <span className={cn(value ? "text-dc-red-text" : "text-dc-faint")}>{count(value)}</span>;
export const numberCell = (value: number | undefined) => (value === undefined ? <span className="text-dc-faint">—</span> : <span className={cn(!value && "text-dc-faint")}>{count(value)}</span>);

export interface ColumnDef<T> {
  key: string;
  label: string;
  /** Under the label, smaller: "last 7 days". */
  sub?: string;
  /** What it counts: the header's hover. */
  hint?: string;
  numeric?: boolean;
  /** Text that wraps (a summary), within a width. */
  wrap?: boolean;
  /** Left out on phones (what the opened row says too). */
  wide?: boolean;
  /** Not a sort key. */
  fixed?: boolean;
  cell: (row: T) => ReactNode;
  /**
   * The first column of a table whose rows open: under the row's open button, outside it, in line with its text. For
   * what a button can't hold, as a link.
   */
  after?: (row: T) => ReactNode;
}

export interface TableState {
  query: string;
  team: boolean;
}

/**
 * A table that scrolls inside its card (its first column held at the left), sorted by any column; with `search`, a
 * search box, a "the team's too" switch and a count above it. With `expand`, a row opens to show more beneath it (its
 * first cell's button, or a click anywhere on it). Search and the switch, the open rows and the sort can be held by the
 * caller (`state`, `open`, `sort`), so they outlast the table (a tab closed and opened again). With `more`, only that
 * many rows show at first (sorted and searched as the whole), and a button shows the rest.
 */
export function Table<T extends { id: string }>(props: {
  label: string; rows: T[]; columns: ColumnDef<T>[]; initial: Sort<string>; filter?: (rows: T[], state: TableState) => T[];
  search?: string; teamLabel?: string; state?: [TableState, (state: TableState) => void]; above?: ReactNode; expand?: (row: T) => ReactNode;
  open?: [Set<string>, (open: Set<string>) => void]; sort?: [Sort<string>, (sort: Sort<string>) => void]; maxHeight?: string; empty?: string; more?: number;
}) {
  const own = useState<TableState>({ query: "", team: false });
  const [state, setState] = props.state ?? own;
  const ownOpen = useState<Set<string>>(() => new Set());
  const [open, setOpen] = props.open ?? ownOpen;
  const ownSort = useState<Sort<string>>(props.initial);
  const [sort, setSort] = props.sort ?? ownSort;
  const { rows, filter } = props;
  const found = useMemo(() => sortRows(filter ? filter(rows, state) : rows, sort), [rows, filter, state, sort]);
  const [all, setAll] = useState(false);
  const shown = props.more && !all ? found.slice(0, props.more) : found;
  const toggle = (id: string) => {
    const next = new Set(open);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setOpen(next);
  };
  const switchId = `${props.label.replaceAll(" ", "-")}-team`;
  return (
    <>
      {props.above}
      {props.search ? (
        <div className="mb-2.5 flex flex-wrap items-center gap-x-3.5 gap-y-2">
          <Input
            type="search" value={state.query} onChange={(event) => setState({ ...state, query: event.target.value })} placeholder={props.search} aria-label={props.search}
            className="h-8 max-w-sm min-w-0 flex-1 basis-56 text-sm"
          />
          {props.teamLabel ? <Toggle id={switchId} label={props.teamLabel} checked={state.team} onChange={(team) => setState({ ...state, team })} /> : null}
          <span aria-live="polite" className="text-xs text-muted-foreground tabular-nums">{count(found.length)} {props.more ? "found" : "shown"}</span>
        </div>
      ) : null}
      <div className="overflow-auto overscroll-x-contain rounded-lg border" style={{ maxHeight: props.maxHeight ?? "34rem" }}>
        <table aria-label={props.label} className="w-full border-separate border-spacing-0 text-xs tabular-nums">
          <thead>
            <tr>
              {props.columns.map((column, index) => {
                const active = sort.key === column.key;
                // A number's long label wraps onto two lines, so its column stays as narrow as its figures.
                const label = (
                  <>
                    <span className={cn(column.numeric && "inline-block max-w-[7.5rem] whitespace-normal")}>{column.label}</span>
                    {active ? sort.dir > 0 ? <ArrowUp className="size-3 shrink-0" /> : <ArrowDown className="size-3 shrink-0" /> : null}
                  </>
                );
                return (
                  <th
                    key={column.key}
                    scope="col"
                    title={column.hint}
                    aria-sort={column.fixed ? undefined : active ? (sort.dir > 0 ? "ascending" : "descending") : "none"}
                    className={cn(
                      "sticky top-0 z-[2] border-b bg-card px-2 py-2 align-bottom font-medium whitespace-nowrap text-muted-foreground",
                      column.numeric ? "text-right" : "text-left", index === 0 && "left-0 z-[3]", column.wide && "max-sm:hidden",
                    )}
                  >
                    {column.fixed ? (
                      <span className="inline-flex items-center gap-0.5">{label}</span>
                    ) : (
                      <button type="button" onClick={() => setSort(nextSort(sort, column.key))} className={cn("inline-flex items-end gap-0.5 rounded hover:text-foreground", column.numeric ? "text-right" : "text-left", FOCUS)}>
                        {label}
                      </button>
                    )}
                    {column.sub ? <span className="block text-[10.5px] font-normal text-dc-faint">{column.sub}</span> : null}
                  </th>
                );
              })}
            </tr>
          </thead>
          <tbody>
            {shown.map((row) => {
              const opened = !!props.expand && open.has(row.id);
              const detail = `${props.label.replaceAll(" ", "-")}-${row.id}`;
              return (
                <Fragment key={row.id}>
                  <tr
                    data-row={row.id}
                    onClick={props.expand ? (event) => !(event.target as HTMLElement).closest("button, a, input") && toggle(row.id) : undefined}
                    className={cn("group/row", props.expand && "cursor-pointer")}
                  >
                    {props.columns.map((column, index) => (
                      <td
                        key={column.key}
                        className={cn(
                          "border-b px-2 py-2 align-top text-foreground group-last/row:border-b-0 group-hover/row:bg-dc-embed",
                          column.numeric && "text-right", column.wrap ? "min-w-44 max-w-64 whitespace-normal break-words" : "whitespace-nowrap", column.wide && "max-sm:hidden",
                          index === 0 && "sticky left-0 z-[1] bg-card", opened && "border-b-transparent bg-dc-embed",
                        )}
                      >
                        {index === 0 && props.expand ? (
                          <>
                            <button
                              type="button" aria-expanded={opened} aria-controls={detail} onClick={() => toggle(row.id)}
                              className={cn("inline-flex items-start gap-1 rounded text-left", FOCUS)}
                            >
                              <ChevronRight aria-hidden className={cn("mt-px size-3.5 shrink-0 text-dc-faint transition-transform", opened && "rotate-90 text-foreground")} />
                              <span>{column.cell(row)}</span>
                            </button>
                            {column.after ? <div className="mt-0.5 pl-[1.125rem]">{column.after(row)}</div> : null}
                          </>
                        ) : (
                          column.cell(row)
                        )}
                      </td>
                    ))}
                  </tr>
                  {opened ? (
                    <tr id={detail}>
                      <td colSpan={props.columns.length} className="border-b bg-dc-field px-3 pt-2.5 pb-3.5 align-top whitespace-normal">
                        <div className="sticky left-3 max-w-[calc(100vw-5rem)] sm:max-w-none">{props.expand!(row)}</div>
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              );
            })}
            {!shown.length ? (
              <tr>
                <td colSpan={props.columns.length} className="px-2 py-6 text-center text-muted-foreground">{props.empty ?? "Nothing matches."}</td>
              </tr>
            ) : null}
          </tbody>
        </table>
      </div>
      {props.more && found.length > props.more ? (
        <Button variant="grey" size="sm" className="mt-2.5" aria-expanded={all} onClick={() => setAll(!all)}>
          {all ? "Show fewer" : `Show all ${count(found.length)}`}
        </Button>
      ) : null}
    </>
  );
}
