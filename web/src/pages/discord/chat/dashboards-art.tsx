import { useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { PageNode, PageTree, PageValue } from "@shared/pages";
import type { Me } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { UserAvatar } from "@/components/user-menu";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { TagView } from "../bot/page/cells";
import { listStore, type PageHost } from "../bot/page/host";
import { PageView } from "../bot/page/render";
import { ART_END, ART_TIMES } from "./dashboards-art-times";
import "./dashboards-art.css";

/**
 * The dashboards window's art (dashboards-window.tsx): a message to camel-builder, its answer, and a dashboard page
 * assembling beside the chat (under it on a phone). The page is the dashboard's own parts (render.tsx's PageView for the
 * chart and the table, the Stat tile's and the Tag's own classes and component), so it is the dashboards' look exactly,
 * themed and translated. It is decoration: hidden from screen readers and out of the Tab order.
 *
 * One clock drives it: every move is a Web Animation on the document's timeline, all started at the same moment, and
 * the number that counts up reads the same clock. It plays once and holds its last frame, which is what the page draws
 * without any animation: with reduced motion that is all there is. `freezeAt` (mock mode's `&artT=`) holds it at that
 * time, for screenshots of the frames. Its root says where it is in `data-art`: playing, done, frozen or still.
 */

const COUNT_MS = ART_TIMES.land - ART_TIMES.count;
const LINE_MS = 700;

/** A quick, confident ease-out for everything that comes in. */
const OUT = "cubic-bezier(0.16, 1, 0.3, 1)";

/**
 * The scene at its real size: the chat and the page side by side, or (a phone) the page under the chat. Its top edge
 * sits under the window's × (dashboards-window.tsx), so the × is over the art's own colour, never on the app's edge.
 */
const WIDE = { width: 702, insetX: 24, top: 50 } as const;
const STACK = { width: 480, insetX: 16, top: 52 } as const;
/** Narrower than this, the page goes under the chat. */
const STACK_UNDER = 480;

type Layout = { kind: "wide" | "stack"; scale: number; x: number; y: number };
function layoutFor(width: number): Layout {
  const kind = width < STACK_UNDER ? "stack" : "wide";
  const at = kind === "wide" ? WIDE : STACK;
  return { kind, scale: Math.max(0.4, (width - at.insetX * 2) / at.width), x: at.insetX, y: at.top };
}

/** A lively server's week: messages a day from Monday, 12,480 in all, up 18% on last week's 10,577. */
const WEEK = [1420, 1610, 1540, 1880, 2050, 2240, 1740] as const;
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

const easeOutCubic = (x: number) => 1 - (1 - x) ** 3;
/** The messages tile's number at `t`. */
const countAt = (t: number) => Math.round(TOTAL * easeOutCubic(Math.min(1, Math.max(0, (t - ART_TIMES.count) / COUNT_MS))));

type Move = { select: string; at: number; ms: number; frames: Keyframe[]; ease?: string; stagger?: number; pseudo?: string };
const rise = (px: number): Keyframe[] => [{ opacity: 0, transform: `translateY(${px}px)` }, { opacity: 1, transform: "none" }];

/** Every move, by what it moves. Each one's last frame is what the page draws anyway. */
function movesOf(grey: string, green: string): Move[] {
  const T = ART_TIMES;
  return [
    { select: '[data-cue="you"]', at: T.you, ms: 320, frames: rise(8) },
    { select: '[data-cue="builder"]', at: T.builder, ms: 300, frames: rise(8) },
    // Typing while it works, then its answer in the same place.
    { select: '[data-cue="dots"]', at: T.builder, ms: T.reply - T.builder + 80, ease: "linear", frames: [{ opacity: 0 }, { opacity: 1, offset: 0.15 }, { opacity: 1, offset: 0.8 }, { opacity: 0 }] },
    { select: '[data-cue="dot"]', at: T.builder + 60, ms: 300, stagger: 90, ease: "ease-in-out", frames: [{ transform: "none", opacity: 0.45 }, { transform: "translateY(-3px)", opacity: 1 }, { transform: "none", opacity: 0.45 }] },
    { select: '[data-cue="reply"]', at: T.reply, ms: 280, frames: [{ opacity: 0 }, { opacity: 1 }] },
    // The page puts itself together beside it.
    { select: '[data-cue="title"]', at: T.title, ms: 320, frames: rise(6) },
    { select: '[data-cue="stat"]', at: T.stat, ms: 360, frames: rise(10) },
    { select: '[data-cue="chart"]', at: T.chart, ms: 360, frames: rise(10) },
    { select: '[data-cue="chart"] [data-series]', at: T.line, ms: LINE_MS, ease: "cubic-bezier(0.45, 0, 0.2, 1)", frames: [{ clipPath: "inset(-6px calc(100% + 6px) -6px -6px)" }, { clipPath: "inset(-6px -6px -6px -6px)" }] },
    { select: '[data-cue="table"]', at: T.table, ms: 240, frames: [{ opacity: 0 }, { opacity: 1 }] },
    { select: '[data-cue="table"] tbody tr', at: T.rows, ms: 340, stagger: T.rowGap, frames: [{ opacity: 0, transform: "translateX(-12px)" }, { opacity: 1, transform: "none" }] },
    // The count lands and the trend turns green.
    { select: '[data-cue="stat"] .dash-tag', pseudo: "::before", at: T.land, ms: 180, ease: "ease-out", frames: [{ backgroundColor: grey }, { backgroundColor: green }] },
    { select: '[data-cue="stat"] .dash-tag', at: T.land, ms: 340, ease: "ease-out", frames: [{ transform: "none" }, { transform: "scale(1.12)", offset: 0.35 }, { transform: "none" }] },
  ];
}

export function DashboardsArt({ me, freezeAt, className }: { me: Me; freezeAt?: number; className?: string }) {
  const { t, locale } = useI18n();
  const root = useRef<HTMLDivElement>(null);
  const count = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  /** Played to the end already: a later change of layout (the window resized) keeps the last frame. */
  const ended = useRef(false);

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

  const number = useMemo(() => new Intl.NumberFormat(locale), [locale]);
  const kind = layout?.kind;
  // The moves: made once the scene is laid out, all on one start time.
  useLayoutEffect(() => {
    const element = root.current;
    if (!element || !kind) return;
    const still = typeof window.matchMedia === "function" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if ((still || ended.current) && freezeAt === undefined) { element.dataset.art = still ? "still" : "done"; return; }
    if (typeof element.animate !== "function") { element.dataset.art = "still"; return; }
    const tag = element.querySelector<HTMLElement>('[data-cue="stat"] .dash-tag');
    const green = tag ? getComputedStyle(tag, "::before").backgroundColor : "";
    const grey = getComputedStyle(element).getPropertyValue("--dc-faint").trim();
    const start = typeof document.timeline?.currentTime === "number" ? document.timeline.currentTime : performance.now();
    const animations: Animation[] = [];
    for (const move of movesOf(grey, green)) {
      if (move.pseudo && !green) continue;
      element.querySelectorAll<HTMLElement>(move.select).forEach((target, index) => {
        try {
          const animation = target.animate(move.frames, { duration: move.ms, delay: move.at + index * (move.stagger ?? 0), easing: move.ease ?? OUT, fill: "backwards", pseudoElement: move.pseudo });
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
  }, [kind, freezeAt, number]);

  // The page's parts, in the viewer's language.
  const parts = useMemo(() => {
    const day = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
    const chart: PageNode = { t: "Chart", p: {
      of: lit(WEEK.map((messages, index) => ({ day: day.format(MONDAY + index * 86_400_000), messages }))),
      kind: lit("line"), x: lit("day"), y: lit("messages"), format: lit("number"), label: lit(t("Messages per day")),
    } };
    const table: PageNode = { t: "Table", p: {
      of: lit([[t("mika"), 1284], [t("juniper"), 1102], [t("theo"), 961]].map(([name, messages]) => ({ name, pic: null, messages }))),
      numbered: lit(true),
      columns: lit([{ key: "name", label: t("Member"), avatar: "pic" }, { key: "messages", label: t("Messages"), format: "number", align: "end" }]),
    } };
    return { chart: hostOf(pageOf(chart), locale, t), table: hostOf(pageOf(table), locale, t) };
  }, [locale, t]);
  const trend = new Intl.NumberFormat(locale, { style: "percent", signDisplay: "exceptZero", maximumFractionDigits: 0 }).format(TOTAL / LAST_WEEK - 1);

  const page = <div className="dart-page">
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
      <div className="dart-col" data-cue="chart"><PageView host={parts.chart} /></div>
    </div>
  </div>;

  const style = layout ? ({ transform: `translate(${layout.x}px, ${layout.y}px) scale(${layout.scale})` } satisfies CSSProperties) : undefined;
  return <div ref={root} aria-hidden="true" inert className={cn("dart", layout && `is-${layout.kind}`, className)}>
    {layout ? <TooltipProvider>
      <div className="dart-scene" style={style}>
        <div className="dart-window">
          <div className="dart-chat">
            <div data-cue="you" className="dart-msg">
              <div className="dart-msg-pic"><UserAvatar me={me} className="size-10 text-[40px]" initialClassName="text-[0.42em] font-bold text-white" /></div>
              <div className="min-w-0">
                <div className="dart-who">{me.name}</div>
                <div className="dart-words">{t("Make me a leaderboard page")}</div>
              </div>
            </div>
            <div data-cue="builder" className="dart-msg">
              <div className="dart-msg-pic"><CamelAvatar className="size-10" /></div>
              <div className="min-w-0">
                <div className="dart-who">{t("camel-builder")}</div>
                <div className="dart-words">
                  <span data-cue="dots" className="dart-dots"><i data-cue="dot" className="dart-dot" /><i data-cue="dot" className="dart-dot" /><i data-cue="dot" className="dart-dot" /></span>
                  <div data-cue="reply">{t("Done. Your leaderboard is ready.")}</div>
                </div>
              </div>
            </div>
          </div>
          {page}
        </div>
      </div>
    </TooltipProvider> : null}
  </div>;
}
