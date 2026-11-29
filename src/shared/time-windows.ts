/**
 * Sliding-window timestamps shared between processes (src/discord/host.ts SendLimiter, src/app/outbound.ts Outbound,
 * cloudflare-worker/src/bot-limits-do.ts). Two processes' windows are joined as multisets: a timestamp's count is the
 * greater of the two, never the sum, so syncing the same windows twice inflates nothing, and three actions taken in one
 * millisecond stay three. Two processes acting in the very same millisecond collapse to one: rare, and on the lenient
 * side. The result is in order and within `floor` (exclusive) .. `ceiling` (inclusive); other values are dropped.
 */
export function unionWindows(mine: readonly number[], theirs: readonly number[], floor: number, ceiling = Number.POSITIVE_INFINITY): number[] {
  const counts = new Map<number, number>();
  const count = (times: readonly number[]) => {
    const seen = new Map<number, number>();
    for (const t of times) {
      if (typeof t !== "number" || !Number.isFinite(t) || t <= floor || t > ceiling) continue;
      seen.set(t, (seen.get(t) ?? 0) + 1);
    }
    for (const [t, n] of seen) if (n > (counts.get(t) ?? 0)) counts.set(t, n);
  };
  count(mine);
  count(theirs);
  const out: number[] = [];
  for (const t of [...counts.keys()].sort((a, b) => a - b)) for (let i = counts.get(t)!; i > 0; i--) out.push(t);
  return out;
}
