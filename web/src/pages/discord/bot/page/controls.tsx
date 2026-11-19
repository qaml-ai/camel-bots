import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, Search, X } from "lucide-react";
import { Select as SelectPrimitive } from "radix-ui";
import { PAGE_LIMITS } from "@shared/pages";
import { Select, SelectContent, SelectItem } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { cellsFit } from "./actions";
import { DASH_LINE, DASH_LIST } from "./dash-select";
import { plain } from "./format";
import { usePageHost, type ListState } from "./host";

/**
 * A Table's or a List's search, filters and numbered pages (docs/design/pages.md, Kit 2; spec 5.4). What a person sets
 * here reaches the data handler under fixed names: `q`, each filter's own name, `page` (from 1) and `limit`. The state
 * lives in the page's host (host.ts), never in the URL or the browser's storage.
 */

export interface Filter {
  name: string; label: string; choices: Array<{ label: string; value: unknown }>;
  /**
   * Kit 4 (spec 5): the choices are this field of the list's answer, beside its `rows` (`choices: "items"` reads
   * `answer.items`). Empty until the answer is in (`withChoices`); nothing is sent for it until one is picked.
   */
  from?: string;
}
export interface ListControls {
  /** Numbered pages: `of` reads `.rows`, and the answer may say its `total`. */
  paged: boolean;
  /** Rows on a page. */
  limit: number;
  /** The search box's grey hint, when it has one. */
  search?: string;
  filters: Filter[];
}

/** A list's controls, from its props as the compiler wrote them. null: it has none, and draws as before kit 2. */
export function controlsOf(props: Record<string, unknown>): ListControls | null {
  const paged = props.paged === true;
  const search = typeof props.search === "string" ? props.search : props.search === true ? "" : undefined;
  const filters = (Array.isArray(props.filters) ? props.filters : []).flatMap((filter: unknown) => {
    if (!filter || typeof filter !== "object") return [];
    const f = filter as Record<string, unknown>;
    const label = typeof f.label === "string" ? f.label : String(f.name);
    // Kit 4: choices named from the answer, drawn once it is in.
    if (typeof f.name === "string" && typeof f.choices === "string" && f.choices) return [{ name: f.name, label, choices: [], from: f.choices }];
    const choices = choicesOf(f.choices);
    return typeof f.name === "string" && choices.length ? [{ name: f.name, label, choices }] : [];
  });
  if (!paged && search === undefined && !filters.length) return null;
  const given = typeof props.limit === "number" && Number.isFinite(props.limit) ? Math.floor(props.limit) : paged ? PAGE_LIMITS.pageRows : PAGE_LIMITS.rowsDefault;
  return { paged, limit: Math.min(PAGE_LIMITS.rows, Math.max(1, given)), search, filters };
}

/** A filter's choices as written, or as the answer gave them: each `{ label, value }`, 25 at most. */
export function choicesOf(value: unknown): Filter["choices"] {
  return (Array.isArray(value) ? value : []).flatMap((choice: unknown) => (choice && typeof choice === "object" && "value" in choice ? [{ label: plain((choice as { label?: unknown }).label ?? (choice as { value: unknown }).value), value: (choice as { value: unknown }).value }] : [])).slice(0, PAGE_LIMITS.filterChoices);
}

/**
 * Kit 4: the controls with each answer-named filter's choices from `answer` (the list's answer, the object its `rows`
 * are in). One whose field isn't a list of choices has none, and isn't drawn.
 */
export function withChoices(controls: ListControls, answer: unknown): ListControls {
  if (!controls.filters.some(filter => filter.from)) return controls;
  const at = answer && typeof answer === "object" && !Array.isArray(answer) ? answer as Record<string, unknown> : {};
  return { ...controls, filters: controls.filters.map(filter => (filter.from ? { ...filter, choices: Object.hasOwn(at, filter.from) ? choicesOf(at[filter.from]) : [] } : filter)) };
}

/** A filter's first state: its first choice; an answer-named one's is "" (nothing picked, nothing sent). */
const firstPick = (filter: Filter) => (filter.from || !filter.choices[0] ? "" : String(filter.choices[0].value));

/** Where a list starts: no search, every filter on its first choice, page one. */
export const firstState = (controls: ListControls): ListState => ({ typed: "", q: "", filters: Object.fromEntries(controls.filters.map(filter => [filter.name, firstPick(filter)])), page: 1 });

/** Whether a person has narrowed the list: a search, or a filter off its first choice. */
export const narrowed = (controls: ListControls, state: ListState) => state.q !== "" || controls.filters.some(filter => {
  const picked = state.filters[filter.name] ?? "";
  return filter.from ? picked !== "" && picked !== String(filter.choices[0]?.value ?? "") : picked !== firstPick(filter);
});

/** The pick a filter shows: an answer-named one with nothing picked shows its first choice. */
export const shownPick = (filter: Filter, state: ListState) => {
  const picked = state.filters[filter.name] ?? "";
  return filter.from && picked === "" && filter.choices[0] ? String(filter.choices[0].value) : picked;
};

/**
 * What the controls write over the fetch's compiled args (spec 5.4): each filter's picked value, `page` and `limit`
 * with `paged`, and `q` when there are words, trimmed and cut at 100 characters. The first state is exactly what the
 * compiler wrote, so a list nobody touched asks as it always did.
 */
export function listArgs(controls: ListControls, state: ListState): Record<string, unknown> {
  const args: Record<string, unknown> = {};
  for (const filter of controls.filters) {
    const picked = state.filters[filter.name];
    // An answer-named filter sends only a pick a person made among the choices the answer gave.
    if (filter.from) {
      const chosen = picked ? filter.choices.find(choice => String(choice.value) === picked) : undefined;
      if (chosen) args[filter.name] = chosen.value;
      continue;
    }
    args[filter.name] = (filter.choices.find(choice => String(choice.value) === picked) ?? filter.choices[0]!).value;
  }
  if (controls.paged) Object.assign(args, { page: state.page, limit: controls.limit });
  const q = [...state.q.trim()].slice(0, PAGE_LIMITS.searchCharacters).join("");
  if (q) args.q = q;
  return args;
}

/** A filter picked: back to page one, the search words kept (spec 5.4, "What resets"). */
export const pickFilter = (state: ListState, name: string, value: string): ListState => ({ ...state, filters: { ...state.filters, [name]: value }, page: 1, endsAt: undefined });

/** How many pages there are: never fewer than one. */
export const pageCount = (total: number, limit: number) => Math.max(1, Math.ceil(total / limit));

/**
 * The pager's numbers (spec 5.4): the first page, the last, the current one and one on each side of it. A gap of one
 * page shows that page's number; a longer one is a "…" (null), which is not a button. 62 of 124: 1 … 61 62 63 … 124.
 */
export function pagerNumbers(page: number, pages: number): Array<number | null> {
  const shown = [...new Set([1, pages, page - 1, page, page + 1])].filter(n => n >= 1 && n <= pages).sort((a, b) => a - b);
  const out: Array<number | null> = [];
  for (const n of shown) {
    const last = out.length ? (out[out.length - 1] ?? shown[shown.indexOf(n) - 1]!) : 0;
    if (out.length && n - (last as number) === 2) out.push(n - 1);
    else if (out.length && n - (last as number) > 2) out.push(null);
    out.push(n);
  }
  return out;
}

/** A list's answer, paged or not: its rows, and the total when the handler said it. */
export interface Answer { rows: unknown[]; total?: number }

/**
 * After an answer, the page to fetch instead (spec 5.4, "When the list got shorter"), or null to draw it. With a total,
 * a page past the end goes to the last page. Without one, an empty page that is not the first steps back one; the
 * page Next led past holds Next off. `steps` is how many it has walked already: it asks three times at most.
 */
export function settle(state: ListState, answer: Answer, controls: ListControls, steps: number): ListState | null {
  if (!controls.paged || steps >= 2) return null;
  if (answer.total !== undefined) {
    const pages = pageCount(answer.total, controls.limit);
    return state.page > pages ? { ...state, page: pages } : null;
  }
  if (answer.rows.length || state.page <= 1) return null;
  return steps === 0 ? { ...state, page: state.page - 1, endsAt: state.page - 1 } : { ...state, page: 1 };
}

/**
 * The search box's timer (spec 5.4): it sends 400ms after the last key, or at once on Enter. It sends a box that is
 * empty or holds two or more characters; Enter sends one.
 */
export class SearchTimer {
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly send: (q: string) => void, private readonly wait = 400) {}
  typed(text: string) {
    this.cancel();
    const words = text.trim();
    if (words.length === 1) return;
    this.timer = setTimeout(() => { this.timer = null; this.send(words); }, this.wait);
  }
  enter(text: string) {
    this.cancel();
    this.send(text.trim());
  }
  cancel() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }
}

/** A list's state, kept in the page's host under `key`, so a tab change inside the page keeps it. */
export function useListState(key: string, controls: ListControls): [ListState, (next: ListState) => void] {
  const { lists } = usePageHost();
  const [state, setState] = useState<ListState>(() => lists.get(key) ?? firstState(controls));
  const set = useCallback((next: ListState) => { lists.set(key, next); setState(next); }, [lists, key]);
  return [state, set];
}

/** Whether the bar's search and filters share a line (the search at its least, 240px) or stack, measured (seventh note 5). */
function useStacked(bar: React.RefObject<HTMLDivElement | null>, filters: React.RefObject<HTMLDivElement | null>) {
  const [stacked, setStacked] = useState(false);
  useLayoutEffect(() => {
    const box = bar.current, picks = filters.current;
    if (!box || !picks) return;
    const check = () => {
      const room = box.clientWidth - 32;
      // The filters' own width (their scroll width while they scroll sideways), the 240px search and the 12px between.
      setStacked(room < 528 || picks.scrollWidth + 240 + 12 > room);
    };
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(box);
    return () => observer.disconnect();
  }, [bar, filters]);
  return stacked;
}

/**
 * The bar over a list (spec 5.4, the boards' `.m-bar`): a search box that grows from 240 to 320px, and the filters to
 * its right. When they do not fit one line, the filters take their own line under a full-width search and scroll
 * sideways at their normal size. It stays while the list is empty, loading or failed, so a search that found nothing
 * can be cleared. The box's magnifier is at its right end, as Discord's and the boards' are; once there are words in
 * it, the clear cross takes that place.
 */
export function ControlsBar({ controls, state, set, timer, off }: { controls: ListControls; state: ListState; set: (next: ListState) => void; timer: SearchTimer; off?: boolean }) {
  const { t } = usePageHost();
  const bar = useRef<HTMLDivElement>(null), picks = useRef<HTMLDivElement>(null);
  const stacked = useStacked(bar, picks);
  const box = useRef<HTMLInputElement>(null);
  const hint = controls.search || t("Search");
  const pick = (name: string, value: string) => set(pickFilter(state, name, value));
  return <div ref={bar} className={cn("dash-bar", stacked && "is-stacked")}>
    {controls.search !== undefined ? <label className="dash-search">
      <input ref={box} type="search" value={state.typed} placeholder={hint} aria-label={hint} disabled={off} maxLength={PAGE_LIMITS.searchCharacters}
        onChange={event => { set({ ...state, typed: event.target.value }); timer.typed(event.target.value); }}
        onKeyDown={event => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) { event.preventDefault(); timer.enter(state.typed); }
          // Escape empties the box and the search (the box first: the search then writes over it).
          else if (event.key === "Escape" && state.typed) { event.preventDefault(); event.stopPropagation(); set({ ...state, typed: "" }); timer.enter(""); }
        }} />
      {state.typed ? <button type="button" className="dash-clear dash-focus" aria-label={t("Clear search")} onClick={() => { set({ ...state, typed: "" }); timer.enter(""); box.current?.focus(); }}>
        <X aria-hidden="true" />
      </button> : <Search aria-hidden="true" />}
    </label> : null}
    <div ref={picks} className="dash-picks">
      {controls.filters.filter(filter => filter.choices.length > 0).map(filter => filter.choices.length === 2
        ? <TwoWay key={filter.name} filter={filter} value={shownPick(filter, state)} off={off} onPick={value => pick(filter.name, value)} />
        : <FilterPick key={filter.name} filter={filter} value={shownPick(filter, state)} off={off} onPick={value => pick(filter.name, value)} />)}
    </div>
  </div>;
}

/**
 * A filter of three or more: the app's own select, as a quiet box with its label and, shut, its pick beside it, as
 * any select shows what is chosen (kit 5, §5: "Show Every rule", the first choice too). Its list keeps the app's 32px
 * lines (the 40px ones are a window's).
 */
function FilterPick({ filter, value, off, onPick }: { filter: Filter; value: string; off?: boolean; onPick: (value: string) => void }) {
  const chosen = filter.choices.find(choice => String(choice.value) === value) ?? filter.choices[0];
  const set = chosen !== undefined && chosen !== filter.choices[0];
  return <Select value={`=${value}`} onValueChange={next => onPick(next.slice(1))} disabled={off}>
    <SelectPrimitive.Trigger className={cn("dash-filter dash-focus", set && "is-set")} aria-label={chosen ? `${filter.label}: ${chosen.label}` : filter.label}>
      <span>{filter.label}</span>
      {chosen ? <b>{chosen.label}</b> : null}
      <SelectPrimitive.Icon asChild><ChevronDown aria-hidden="true" /></SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
    <SelectContent position="popper" align="start" sideOffset={4} className={DASH_LIST}>
      {filter.choices.map(choice => <SelectItem key={String(choice.value)} value={`=${String(choice.value)}`} className={DASH_LINE}>{choice.label}</SelectItem>)}
    </SelectContent>
  </Select>;
}

/**
 * A filter of exactly two choices: a two-part switch, the chosen part grey. One keyboard stop, the arrows move. When
 * the two do not fit (measured), or cannot be measured, it is the drop-down.
 */
function TwoWay({ filter, value, off, onPick }: { filter: Filter; value: string; off?: boolean; onPick: (value: string) => void }) {
  const measure = useRef<HTMLDivElement>(null);
  const [fits, setFits] = useState(true);
  useLayoutEffect(() => {
    const line = measure.current;
    const box = line?.parentElement?.parentElement;
    if (!line || !box) { setFits(false); return; }
    // The two parts at their own width against the room the bar gives them.
    const check = () => setFits(cellsFit(line.scrollWidth, box.clientWidth));
    check();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(check);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);
  // Its own radio group: two lists with a filter of the same name never share one.
  const name = useId();
  return <div className="dash-two-slot">
    <div ref={measure} className="dash-two is-measure" aria-hidden="true">{filter.choices.map(choice => <span key={String(choice.value)} className="dash-two-part">{choice.label}</span>)}</div>
    {fits
      ? <div role="radiogroup" aria-label={filter.label} className="dash-two">
        {filter.choices.map(choice => {
          const on = String(choice.value) === value;
          return <label key={String(choice.value)} className={cn("dash-two-part", on && "is-on")}>
            <input type="radio" name={name} value={String(choice.value)} checked={on} disabled={off} onChange={() => onPick(String(choice.value))} />
            <span>{choice.label}</span>
          </label>;
        })}
      </div>
      : <FilterPick filter={filter} value={value} off={off} onPick={onPick} />}
  </div>;
}

/**
 * The pager under a paged list (spec 5.4, C10): "Showing 611–620 of 1,240" at the left; Back, the round page numbers
 * and Next at the right. With no total: Back, "Page 2", Next, and Next is on while the page came back full. Under 560px
 * of room: Back, "Page 62 of 124", Next at 40px, no numbers and no count. No pager when everything fits on one page.
 * Back and Next turned off keep their colour at half strength and keep the focus, which moves to the other one.
 */
export function Pager({ controls, state, answer, onPage }: { controls: ListControls; state: ListState; answer: Answer; onPage: (page: number) => void }) {
  const { t, locale } = usePageHost();
  const number = new Intl.NumberFormat(locale);
  const back = useRef<HTMLButtonElement>(null), next = useRef<HTMLButtonElement>(null);
  const { page } = state;
  const { limit } = controls;
  const total = answer.total;
  const pages = total !== undefined ? pageCount(total, limit) : undefined;
  const hasNext = pages !== undefined ? page < pages : answer.rows.length >= limit && state.endsAt !== page;
  const hasBack = page > 1;
  // Focus stays on what was pressed, or goes to the other of Back and Next when that one turned off.
  useEffect(() => {
    const at = document.activeElement;
    if (at === back.current && !hasBack && hasNext) next.current?.focus();
    else if (at === next.current && !hasNext && hasBack) back.current?.focus();
  }, [hasBack, hasNext]);
  if (!hasBack && !hasNext) return null;
  const from = (page - 1) * limit + 1, to = (page - 1) * limit + answer.rows.length;
  const step = (to: number, on: boolean) => () => { if (on) onPage(to); };
  return <div className="dash-pager-row">
    {total !== undefined && answer.rows.length ? <span className="dash-count">{t("Showing {from}–{to} of {total}", { from: number.format(from), to: number.format(to), total: number.format(total) })}</span> : null}
    <nav className={cn("dash-pager", pages !== undefined && "has-numbers")} aria-label={t("Pages")}>
      <button ref={back} type="button" className="dash-step dash-focus" aria-disabled={!hasBack || undefined} onClick={step(page - 1, hasBack)}>
        <ChevronLeft aria-hidden="true" />{t("Back")}
      </button>
      {pages !== undefined ? <span className="dash-pager-numbers">
        {pagerNumbers(page, pages).map((n, index) => n === null
          ? <span key={`gap-${index}`} className="dash-gap" aria-hidden="true">…</span>
          : <button key={n} type="button" className="dash-page-n dash-focus" aria-current={n === page ? "page" : undefined} aria-label={t("Page {n}", { n: number.format(n) })} onClick={() => { if (n !== page) onPage(n); }}>{number.format(n)}</button>)}
      </span> : null}
      <span className="dash-at">{pages !== undefined ? t("Page {n} of {pages}", { n: number.format(page), pages: number.format(pages) }) : t("Page {n}", { n: number.format(page) })}</span>
      <button ref={next} type="button" className="dash-step dash-focus" aria-disabled={!hasNext || undefined} onClick={step(page + 1, hasNext)}>
        {t("Next")}<ChevronRight aria-hidden="true" />
      </button>
    </nav>
  </div>;
}
