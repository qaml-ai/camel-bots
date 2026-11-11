import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { Paperclip } from "lucide-react";
import type { PageNode, PageTree, PageValue } from "@shared/pages";
import type { Me } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { UserAvatar } from "@/components/user-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { slugName } from "@/lib/naming";
import { cn } from "@/lib/utils";
import { TagView } from "../bot/page/cells";
import { CHART_BELOW, ChartView } from "../bot/page/chart";
import { listStore, type PageHost } from "../bot/page/host";
import { PageView } from "../bot/page/render";
import { ART_END, ART_TIMES } from "./dashboards-art-times";
import { SideSwitch } from "./dashboard-panel";
import "./dashboards-art.css";

/**
 * The dashboards window's art (dashboards-window.tsx): a message to camel-builder, and the page it makes building
 * itself on the preview window's Dashboard side, beside the chat (under it on a phone). The preview's top row is the
 * real Channel/Dashboard switch, so people see where Show me takes them. The page is the dashboard's own parts (the
 * table through render.tsx's PageView, the chart's ChartView in its card, the Stat tile's classes and the real Tag),
 * so it is the dashboards' look exactly, translated. It is decoration: hidden from screen readers, out of the Tab order.
 *
 * One clock drives it (dashboards-art-times.ts): every move is a Web Animation on the document's timeline, all started
 * at the same moment, and the number that counts up reads the same clock. It plays once and holds its last frame, which
 * is what the page draws without any animation: with reduced motion that is all there is. `freezeAt` (mock mode's
 * `&artT=`) holds it at that time, for screenshots of the frames. Its root says where it is in `data-art`: playing,
 * done, frozen or still. Its height is the scene's settled size from the first frame: nothing moves the window's words.
 */

/** Quick, then still: the cards, the rows and the messages coming in. */
const OUT = "cubic-bezier(0.2, 0.8, 0.2, 1)";

/**
 * The scene at its real size: the chat and the Dashboard side next to each other, or (a phone) the page under the chat.
 * Wide, the whole window shows; on a phone the art ends under the second row and fades. `top` leaves the window's ×
 * and its focus ring clear room above the scene (dashboards-window.tsx).
 */
const WIDE = { width: 756, insetX: 24, top: 44, below: 24 } as const;
const STACK = { width: 480, insetX: 12, top: 40, below: 0 } as const;
/** Narrower than this, the page goes under the chat. */
const STACK_UNDER = 480;
/** The phone's fade, under the rows that show (dashboards-art.css). */
const FADE = 32;

type Layout = { kind: "wide" | "stack"; scale: number; x: number; y: number };
function layoutFor(width: number): Layout {
  const kind = width < STACK_UNDER ? "stack" : "wide";
  const at = kind === "wide" ? WIDE : STACK;
  return { kind, scale: Math.max(0.4, (width - at.insetX * 2) / at.width), x: at.insetX, y: at.top };
}

/** A lively, growing server's week: messages a day from Monday, 12,480 in all: 18% up on last week's 10,577. */
const WEEK = [1000, 1250, 1180, 1850, 2150, 2350, 2700] as const;
const TOTAL = WEEK.reduce((sum, day) => sum + day, 0);
const LAST_WEEK = 10577;
/** A Monday, for the days' short names in the viewer's language. */
const MONDAY = Date.UTC(2026, 10, 9);

const lit = (value: unknown): PageValue => ({ lit: value as never });
/** A page of one part, all its values written in, so nothing is fetched. */
const pageOf = (part: PageNode): PageTree => ({
  v: 1, id: "dashboards-art", title: lit(""), access: "member", refresh: "live", data: [], methods: [], configKeys: [], sourceHash: "dashboards-art",
  root: { t: "Page", p: {}, c: [part] },
});
function hostOf(tree: PageTree, locale: string, t: PageHost["t"]): PageHost {
  return {
    tree, config: {}, guild: null, locale, t, botName: "", isOwner: false, preview: false, lists: listStore(),
    useData: () => ({ states: new Map(), retry: () => {} }),
    call: async () => ({ outcome: "ok" }),
    renderSettings: () => null,
  };
}

/** cubic-bezier(0.33, 1, 0.68, 1), the ease-out cubic. */
const easeOutCubic = (x: number) => 1 - (1 - x) ** 3;
/** The messages tile's number at `t`: up with the ease-out, and once less than half a percent is left, the total. */
function countAt(t: number): number {
  const value = Math.round(TOTAL * easeOutCubic(Math.min(1, Math.max(0, (t - ART_TIMES.count) / (ART_TIMES.land - ART_TIMES.count)))));
  return TOTAL - value < TOTAL * 0.005 ? TOTAL : value;
}

type Move = { select: string; at: number; ms: number; frames: Keyframe[]; ease?: string; pseudo?: string; iterations?: number; each?: (index: number) => number; phase?: (index: number) => number };
const rise = (px: number): Keyframe[] => [{ opacity: 0, transform: `translateY(${px}px)` }, { opacity: 1, transform: "none" }];

/**
 * Every move, by what it moves. Each one's last frame is what the page draws anyway. `rowAt`: when each row comes in
 * (a row under the art's edge comes with the one before it, so it adds no wait).
 */
function movesOf(grey: string, green: string, rowAt: (index: number) => number): Move[] {
  const T = ART_TIMES;
  return [
    { select: '[data-cue="you"]', at: T.you, ms: T.youMs, frames: rise(4) },
    { select: '[data-cue="builder"]', at: T.builder, ms: T.builderMs, frames: rise(4) },
    // Typing while the page builds, then crossed into the answer as the count lands: never a frame with neither.
    { select: '[data-cue="dots"]', at: T.land, ms: T.dotsMs, ease: "linear", frames: [{ opacity: 1 }, { opacity: 0 }] },
    // Each dot a step behind the one before it (a later phase, not a later start), so all three stop as the count lands.
    { select: '[data-cue="dot"]', at: T.builder, ms: 600, iterations: (T.land - T.builder) / 600, ease: "ease-in-out", phase: index => -index / 4,
      frames: [{ opacity: 0.35, transform: "scale(0.85)" }, { opacity: 1, transform: "none", offset: 0.4 }, { opacity: 0.35, transform: "scale(0.85)" }] },
    { select: '[data-cue="reply"]', at: T.reply, ms: T.replyMs, frames: rise(4) },
    // The page: its heading and the stat card, the chart card, then the rows card with its rows.
    { select: '[data-cue="title"]', at: T.stat, ms: T.cardMs, frames: rise(8) },
    { select: '[data-cue="stat"]', at: T.stat, ms: T.cardMs, frames: rise(8) },
    { select: '[data-cue="chart"]', at: T.chart, ms: T.cardMs, frames: rise(8) },
    // The line from its first point, each point showing as the line reaches it.
    { select: '[data-cue="chart"] [data-series]', at: T.line, ms: T.land - T.line, ease: "cubic-bezier(0.65, 0, 0.35, 1)",
      frames: [{ clipPath: "inset(-6px calc(100% - 6px) -6px -6px)" }, { clipPath: "inset(-6px -6px -6px -6px)" }] },
    { select: '[data-cue="table"]', at: T.rows, ms: T.cardMs, frames: rise(8) },
    { select: '[data-cue="table"] tbody tr', at: 0, ms: T.rowMs, each: rowAt, frames: rise(4) },
    // The count lands and the trend's dot turns green, with one pop.
    { select: '[data-cue="stat"] .dash-tag', pseudo: "::before", at: T.land, ms: T.tagMs, ease: "ease-out", frames: [{ backgroundColor: grey }, { backgroundColor: green }] },
    { select: '[data-cue="stat"] .dash-tag', pseudo: "::before", at: T.land, ms: T.popMs, ease: "ease-out",
      frames: [{ transform: "none" }, { transform: "scale(1.4)", offset: 0.4 }, { transform: "none" }] },
  ];
}

/** Where a part is in the scene's own pixels, from the layout alone: the moves' transforms never change it. */
function sceneTop(scene: HTMLElement, part: HTMLElement): number {
  let top = 0;
  for (let at: HTMLElement | null = part; at && at !== scene; at = at.offsetParent as HTMLElement | null) top += at.offsetTop;
  return top;
}
const sceneBottom = (scene: HTMLElement, part: HTMLElement | null) => (part ? sceneTop(scene, part) + part.offsetHeight : 0);

export function DashboardsArt({ me, bot, freezeAt, className }: { me: Me; bot: { name: string } | null; freezeAt?: number; className?: string }) {
  const { t, locale } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const scene = useRef<HTMLDivElement>(null);
  const count = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  /** How tall the art is, and (wide) how tall the chart's plot is to fill its card, from the scene as laid out. */
  const [fit, setFit] = useState<{ height: number; plot?: number } | null>(null);
  /** Played to the end already: a later change of layout (the window resized) keeps the last frame. */
  const ended = useRef(false);
  /** The layout as it is now, for the moves, which start over only when its kind changes. */
  const shape = useRef<Layout | null>(null);
  shape.current = layout;

  // The scene's size and shape from the art's own width (its layout width: the window's zoom as it opens is a transform).
  useLayoutEffect(() => {
    const element = root.current;
    if (!element) return;
    const measure = (width: number) => setLayout(old => {
      const next = layoutFor(width);
      return old && old.kind === next.kind && Math.abs(old.scale - next.scale) < 0.001 ? old : next;
    });
    measure(element.offsetWidth);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(([entry]) => { if (entry && entry.contentRect.width > 0) measure(entry.contentRect.width); });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  // The art's height, from the layout (never the moves): wide, the whole window; on a phone, down to the second row
  // (or the chart's labels, if lower), then the fade. Wide, the chart's plot fills its card down to the rows' end.
  const kind = layout?.kind;
  useLayoutEffect(() => {
    const box = scene.current;
    if (!box || !layout) return;
    const at = layout.kind === "wide" ? WIDE : STACK;
    const measure = () => {
      const left = box.querySelector<HTMLElement>(".dart-col");
      const card = box.querySelector<HTMLElement>('[data-cue="chart"] .dash-card');
      const head = card?.querySelector<HTMLElement>(".dash-card-head");
      const chart = card?.querySelector<HTMLElement>(".dash-chart");
      const svg = chart?.querySelector<HTMLElement>(":scope > div") ?? null;
      let plot: number | undefined;
      if (layout.kind === "wide" && left?.firstElementChild && left.lastElementChild && card && head && chart && svg) {
        // The rows' column as its parts make it (not as the row stretches it), and what the chart's card has around
        // its plot: its edges, its heading, the chart's padding and the room for the day names.
        const first = left.firstElementChild as HTMLElement, last = left.lastElementChild as HTMLElement;
        const column = last.offsetTop + last.offsetHeight - first.offsetTop;
        const around = card.offsetHeight - card.clientHeight + head.offsetHeight + chart.offsetHeight - svg.offsetHeight + CHART_BELOW;
        plot = Math.max(120, Math.floor(column - around));
      }
      const end = layout.kind === "wide" ? box.offsetHeight + at.below / layout.scale
        : Math.max(sceneBottom(box, box.querySelectorAll<HTMLElement>('[data-cue="table"] tbody tr')[1] ?? null), sceneBottom(box, svg)) + FADE / layout.scale;
      const next = { height: Math.round(layout.y + end * layout.scale), plot };
      setFit(old => (old && old.height === next.height && old.plot === next.plot ? old : next));
    };
    measure();
    // Again when the scene's own size changes (the plot growing to fill its card, the app's font arriving late).
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [layout, locale]);

  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const fitted = fit !== null;
  // The moves: made once the scene is laid out and the art has its height, all on one start time.
  useLayoutEffect(() => {
    const element = root.current;
    const box = scene.current;
    if (!element || !box || !kind || !fitted) return;
    const still = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if ((still || ended.current) && freezeAt === undefined) { element.dataset.art = still ? "still" : "done"; return; }
    if (typeof element.animate !== "function") { element.dataset.art = "still"; return; }
    const tag = box.querySelector<HTMLElement>('[data-cue="stat"] .dash-tag');
    const green = tag ? getComputedStyle(tag, "::before").backgroundColor : "";
    const grey = getComputedStyle(element).getPropertyValue("--dc-faint").trim();
    // A row under the art's edge (a phone's fade) comes with the row before it: it adds no wait.
    const at = shape.current;
    const edge = at ? (element.offsetHeight - (kind === "stack" ? FADE : 0) - at.y) / at.scale : Infinity;
    const seen = [...box.querySelectorAll<HTMLElement>('[data-cue="table"] tbody tr')].map(row => sceneTop(box, row) < edge - 1);
    const rowAt = (index: number) => ART_TIMES.rows + ART_TIMES.rowGap * Math.max(0, seen.slice(0, index + 1).lastIndexOf(true));
    const start = typeof document.timeline?.currentTime === "number" ? document.timeline.currentTime : performance.now();
    const animations: Animation[] = [];
    for (const move of movesOf(grey, green, rowAt)) {
      if (move.pseudo && !green) continue;
      box.querySelectorAll<HTMLElement>(move.select).forEach((target, index) => {
        try {
          const animation = target.animate(move.frames, { duration: move.ms, delay: move.at + (move.each?.(index) ?? 0), easing: move.ease ?? OUT, iterations: move.iterations ?? 1,
            iterationStart: move.phase ? ((move.phase(index) % 1) + 1) % 1 : 0, fill: "backwards", pseudoElement: move.pseudo });
          animation.startTime = start;
          animations.push(animation);
        } catch {
          // A browser without a move (a pseudo-element's, say) shows that part as it ends.
        }
      });
    }
    const value = count.current?.firstChild;
    const show = (time: number) => { if (value) value.nodeValue = number.format(countAt(time)); };
    if (freezeAt !== undefined) {
      for (const animation of animations) { animation.pause(); animation.currentTime = freezeAt; }
      show(freezeAt);
      element.dataset.art = "frozen";
      return () => { for (const animation of animations) animation.cancel(); show(ART_END); };
    }
    element.dataset.art = "playing";
    let frame = 0;
    const tick = () => {
      const now = typeof document.timeline?.currentTime === "number" ? document.timeline.currentTime : performance.now();
      const time = now - start;
      show(time);
      if (time >= ART_END) { ended.current = true; element.dataset.art = "done"; return; }
      frame = requestAnimationFrame(tick);
    };
    show(0);
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      for (const animation of animations) animation.cancel();
      show(ART_END);
    };
    // Once the art has its height (the effect above), so the rows under its edge are known.
  }, [kind, freezeAt, number, fitted]);

  // The page's parts and the chat's words, in the viewer's language.
  const name = bot?.name || t("mochi");
  const parts = useMemo(() => {
    const day = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
    const table: PageNode = { t: "Table", p: {
      of: lit([[t("mika"), 1284], [t("juniper"), 1102], [t("theo"), 961]].map(([who, messages]) => ({ name: who, pic: null, messages }))),
      numbered: lit(true),
      columns: lit([{ key: "name", label: t("Member"), avatar: "pic" }, { key: "messages", label: t("Messages"), format: "number", align: "end" }]),
    } };
    return { week: WEEK.map((messages, index) => ({ day: day.format(MONDAY + index * 86_400_000), messages })), table: hostOf(pageOf(table), locale, t) };
  }, [locale, t]);
  const trend = new Intl.NumberFormat(locale, { style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 0 }).format(TOTAL / LAST_WEEK - 1);
  const channel = `try-${slugName(name) || "mochi"}`;
  const wide = layout?.kind === "wide";
  // "@mochi is ready to try.": the words around the bot's name, which is drawn as Discord's mention.
  const [readyBefore = "", readyAfter = ""] = t("{bot} is ready to try.").split("{bot}");

  const chat = <div className="dart-chat">
    {wide ? <div className="dart-chat-head"><CamelAvatar className="size-6" />{t("camel-builder")}</div> : null}
    <div className="dart-msgs">
      {/* What came before, quieter: the chat goes on above. */}
      {wide ? <div className="dart-msg is-earlier">
        <div className="dart-msg-pic"><CamelAvatar className="size-8" /></div>
        <div className="min-w-0">
          <div className="dart-who">{t("camel-builder")}</div>
          <div className="dart-words">{readyBefore}<span className="dart-mention">@{name}</span>{readyAfter}</div>
        </div>
      </div> : null}
      <div data-cue="you" className="dart-msg">
        <div className="dart-msg-pic"><UserAvatar me={me} className="size-8 text-[32px]" initialClassName="text-[0.42em] font-bold text-white" /></div>
        <div className="min-w-0">
          <div className="dart-who">{me.name}</div>
          <div className="dart-words">{t("Make me a leaderboard page")}</div>
        </div>
      </div>
      <div data-cue="builder" className="dart-msg">
        <div className="dart-msg-pic"><CamelAvatar className="size-8" /></div>
        <div className="min-w-0">
          <div className="dart-who">{t("camel-builder")}</div>
          <div className="dart-words">
            <span data-cue="dots" className="dart-dots"><i data-cue="dot" className="dart-dot" /><i data-cue="dot" className="dart-dot" /><i data-cue="dot" className="dart-dot" /></span>
            <div data-cue="reply">{t("Done. Your leaderboard is ready.")}</div>
          </div>
        </div>
      </div>
    </div>
    {wide ? <div className="dart-box"><span className="dart-clip"><Paperclip className="size-3.5" /></span><span>{t("Message camel-builder")}</span></div> : null}
  </div>;

  const side = <div className="dart-side">
    {/* The preview window's top row (test-panel.tsx), on its Dashboard side. */}
    <div className="@container/row flex h-10 flex-none items-center gap-2 border-b px-3 text-muted-foreground max-[900px]:h-12 max-[900px]:gap-1">
      <SideSwitch channel={channel} side="dashboard" unseen={false} onSide={() => {}} />
    </div>
    <div className="dart-page">
      <div data-cue="title" className="dash-head"><div className="dash-title">{t("Leaderboard")}</div></div>
      <div className="dart-cols">
        <div className="dart-col">
          <div data-cue="stat" className="dash-page">
            <div className="dash-stat">
              <div className="dash-stat-label">{t("Messages this week")}</div>
              <div ref={count} className="dash-stat-value">{number.format(TOTAL)}</div>
              <div className="dash-stat-hint dart-hint"><TagView text={trend} tone="success" /><span>{t("vs. last week")}</span></div>
            </div>
          </div>
          <div data-cue="table"><PageView host={parts.table} /></div>
        </div>
        <div className="dart-col is-chart" data-cue="chart">
          {/* The chart as a page draws it on its own: its card, its name as the heading (render.tsx ChartCard). */}
          <div className="dash-page">
            <div className="dash-card">
              <div className="dash-card-head"><div className="dash-card-title">{t("Messages per day")}</div></div>
              <ChartView rows={parts.week} kind="line" x="day" y="messages" label={t("Messages per day")} format="number" locale={locale} fallbackLabel={t("Chart")} plot={fit?.plot} />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>;

  const style = layout ? ({ transform: `translate(${layout.x}px, ${layout.y}px) scale(${layout.scale})` } satisfies CSSProperties) : undefined;
  return <div ref={root} className={cn("dart", layout && `is-${layout.kind}`, className)} style={fit ? ({ "--dart-h": `${fit.height}px` } as CSSProperties) : undefined}>
    {layout ? <TooltipProvider>
      <div ref={scene} aria-hidden="true" inert className="dart-scene" style={style}>
        <div className="dart-window">{chat}{side}</div>
      </div>
    </TooltipProvider> : null}
  </div>;
}

