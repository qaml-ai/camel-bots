/** Bound sync work before it can acquire a pooled connection, across all apps on this node. */
export type CommandWorkLane = "interactive" | "bulk";
let active = 0;
const waiting: Record<CommandWorkLane, Array<() => void>> = { interactive: [], bulk: [] };
export async function commandWork<T>(work: () => Promise<T>, lane: CommandWorkLane = "interactive"): Promise<T> {
  if (active >= 3) await new Promise<void>(resolve => waiting[lane].push(resolve));
  else active++;
  try { return await work(); }
  finally {
    // A release's public-server fan-out uses only the slots interactive work leaves free.
    const next = waiting.interactive.shift() ?? waiting.bulk.shift();
    if (next) next();
    else active--;
  }
}

/** Discord strips these characters before checking or keeping text. */
export const INVISIBLE = /[\u200B-\u200D\u2060\uFE00-\uFE0F]/g;
