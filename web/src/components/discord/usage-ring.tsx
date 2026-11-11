import type { ReactNode } from "react";
import { showUsageRing, showTimeWarning, type Usage } from "@/lib/usage";
import { Clock, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";

/** One ring: none above a quarter, draining blue on a blue track, full gold on credits, red when out. */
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
  const visible = showUsageRing(usage);
  const size = ringSize({ avatar, gap, thickness }, visible ? usage.state : null, reserve);
  const c = size / 2;
  const inner = avatar / 2 + gap + thickness / 2;
  const rings = (square: boolean) => {
    const path = (half: number, offset: number) => ringPath(c, half, square ? radius + offset : Infinity);
    const innerPath = path(inner, gap + thickness / 2);
    if (!usage || !visible) return null;
    if (usage.state === "out") return <Arc d={innerPath} share={1} color="var(--destructive)" width={thickness} />;
    if (usage.state === "credits") return <Arc d={innerPath} share={1} color="var(--gold)" width={thickness} />;
    return <><Arc d={innerPath} share={1} color="color-mix(in srgb, var(--brand) 30%, transparent)" width={thickness} /><Arc d={innerPath} share={usage.free} color="var(--brand)" width={thickness} /></>;

  };
  return (
    <span data-slot="usage-ring" data-state={usage?.state ?? "none"} className={cn("relative grid flex-none place-items-center", className)} style={{ width: size, height: size }}>
      {children}
      {visible ? (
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
      {usage && pill && (usage.state === "out" || showTimeWarning(usage)) ? (
        <span
          aria-hidden
          data-slot="reset-pill"
          className={cn("pointer-events-none absolute left-1/2 -bottom-[5px] -translate-x-1/2 flex h-5 items-center gap-[3px] rounded-full border-2 px-1.5 text-[11px] leading-none font-bold whitespace-nowrap tabular-nums", usage.state === "out" ? "bg-destructive text-white" : "bg-gold text-[#241a00]", pillBorder)}
        >
          {usage.state === "out" ? <Clock className="size-[11px] flex-none" strokeWidth={2.6} /> : <TriangleAlert className="size-[11px] flex-none" strokeWidth={2.6} />}
          {usage.state === "out" ? usage.resetsIn : usage.runsOutIn}
        </span>
      ) : null}
    </span>
  );
}

/** The picture alone, or space for its one ring. `reserve` keeps tiles aligned. */
export function ringSize({ avatar, gap, thickness }: { avatar: number; gap: number; thickness: number }, state: Usage["state"] | null, reserve = false): number {
  const inner = avatar + 2 * gap + 2 * thickness;
  return reserve || state ? inner : avatar;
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
