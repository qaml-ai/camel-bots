import type { ReactNode } from "react";
import type { Usage } from "@/lib/usage";
import { cn } from "@/lib/utils";

/**
 * A pool's ring around its picture (lib/usage.ts), drawn from 12 o'clock clockwise with round ends:
 * - free: the blue arc is the free AI left, on a dark track;
 * - on your credits: the track is empty, and a gold ring around it (a gap apart) fills to the forecast, on a dim gold
 *   track: full while the credits should last until the reset;
 * - out of credits: a red ring and (`pill`) a red pill at the bottom right with the time until the reset.
 * Nothing in it moves. `reserve`: keep the outer ring's room in every state, where a layout needs a steady size (the
 * menu's tiles). `shape`: round, a rounded square (`radius`, the picture's corner), or round that turns square on its
 * rail item's hover (`morph`) as the rail's icons do.
 */
export function UsageRing({
  usage, avatar, gap, thickness, shape = "circle", radius = 0, reserve = false, pill = false, pillBorder = "border-background", className, children,
}: {
  usage: Usage | null;
  avatar: number;
  gap: number;
  thickness: number;
  shape?: "circle" | "square" | "morph";
  radius?: number;
  reserve?: boolean;
  pill?: boolean;
  /** The pill's 2px edge, in the colour of what's behind it. */
  pillBorder?: string;
  className?: string;
  children: ReactNode;
}) {
  const size = ringSize({ avatar, gap, thickness }, usage?.state ?? null, reserve);
  const c = size / 2;
  const inner = avatar / 2 + gap + thickness / 2;
  const outer = inner + gap + thickness;
  const rings = (square: boolean) => {
    const path = (half: number, offset: number) => ringPath(c, half, square ? radius + offset : Infinity);
    const innerPath = path(inner, gap + thickness / 2);
    const outerPath = path(outer, 2 * gap + thickness * 1.5);
    if (!usage) return null;
    if (usage.state === "out") return <Arc d={innerPath} share={1} color="var(--destructive)" width={thickness} />;
    return (
      <>
        <Arc d={innerPath} share={1} color="var(--input)" width={thickness} />
        {usage.state === "free" ? <Arc d={innerPath} share={usage.free} color="var(--brand)" width={thickness} /> : null}
        {usage.state === "credits" ? (
          <>
            <Arc d={outerPath} share={1} color="var(--gold-dim)" width={thickness} />
            <Arc d={outerPath} share={usage.fraction} color="var(--gold)" width={thickness} />
          </>
        ) : null}
      </>
    );
  };
  return (
    <span data-slot="usage-ring" data-state={usage?.state ?? "none"} className={cn("relative grid flex-none place-items-center", className)} style={{ width: size, height: size }}>
      {children}
      {usage ? (
        <svg aria-hidden width={size} height={size} viewBox={`0 0 ${size} ${size}`} fill="none" className="pointer-events-none absolute inset-0 overflow-visible">
          {shape === "morph" ? (
            <>
              <g className="group-hover/item:hidden">{rings(false)}</g>
              <g className="hidden group-hover/item:inline">{rings(true)}</g>
            </>
          ) : (
            rings(shape === "square")
          )}
        </svg>
      ) : null}
      {usage?.state === "out" && pill ? (
        <span
          aria-hidden
          data-slot="reset-pill"
          className={cn("pointer-events-none absolute -right-2 -bottom-[5px] flex h-5 items-center rounded-full border-2 bg-destructive px-1.5 text-[11px] leading-none font-bold whitespace-nowrap text-white tabular-nums", pillBorder)}
        >
          {usage.resetsIn}
        </span>
      ) : null}
    </span>
  );
}

/** How big a ring is: the picture alone with no state, the inner ring, or both (on credits, or `reserve`). */
export function ringSize({ avatar, gap, thickness }: { avatar: number; gap: number; thickness: number }, state: Usage["state"] | null, reserve = false): number {
  const inner = avatar + 2 * gap + 2 * thickness;
  if (reserve || state === "credits") return inner + 2 * gap + 2 * thickness;
  return state ? inner : avatar;
}

/** One ring, `share` of it (0 to 1) from the top: nothing at 0, a whole ring at 1. */
function Arc({ d, share, color, width }: { d: string; share: number; color: string; width: number }) {
  if (!(share > 0)) return null;
  const whole = share >= 1;
  return <path d={d} pathLength={100} stroke={color} strokeWidth={width} strokeLinecap="round" strokeDasharray={whole ? undefined : `${share * 100} 100`} />;
}

/** A ring's line from 12 o'clock clockwise: a circle of radius `half` around (c, c), or a rounded square with corner `r`. */
function ringPath(c: number, half: number, r: number): string {
  if (r >= half) return `M ${c} ${c - half} A ${half} ${half} 0 1 1 ${c} ${c + half} A ${half} ${half} 0 1 1 ${c} ${c - half}`;
  const [l, t, right, b] = [c - half, c - half, c + half, c + half];
  return `M ${c} ${t} H ${right - r} A ${r} ${r} 0 0 1 ${right} ${t + r} V ${b - r} A ${r} ${r} 0 0 1 ${right - r} ${b} H ${l + r} A ${r} ${r} 0 0 1 ${l} ${b - r} V ${t + r} A ${r} ${r} 0 0 1 ${l + r} ${t} Z`;
}
