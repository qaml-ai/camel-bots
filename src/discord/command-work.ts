/** Bound sync work before it can acquire a pooled connection, across all apps on this node. */
let active = 0;
const waiting: Array<() => void> = [];
export async function commandWork<T>(work: () => Promise<T>): Promise<T> {
  if (active >= 3) await new Promise<void>(resolve => waiting.push(resolve));
  else active++;
  try { return await work(); }
  finally {
    const next = waiting.shift();
    if (next) next();
    else active--;
  }
}

/** Discord strips these characters before checking or keeping text. */
export const INVISIBLE = /[\u200B-\u200D\u2060\uFE00-\uFE0F]/g;
