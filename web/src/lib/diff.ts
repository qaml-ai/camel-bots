/** A line of a diff: kept, added or removed, with its number on each side it is on. */
export type DiffLine = { kind: "same" | "add" | "del"; text: string; oldLine?: number; newLine?: number };
/** Shown lines, or a run of unchanged ones folded away. */
export type DiffRow = DiffLine | { kind: "fold"; count: number };

/** Past this many edits the diff is just "everything changed": Myers' trace grows with edits × lines. */
const MAX_EDITS = 2000;

const split = (text: string) => (text === "" ? [] : text.replace(/\n$/, "").split("\n"));

/** The line diff of `before` → `after` (Myers' algorithm, after trimming what they share at both ends). */
export function diffLines(before: string, after: string): DiffLine[] {
  const a = split(before);
  const b = split(after);
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const middle = edits(a.slice(start, endA), b.slice(start, endB));
  const out: DiffLine[] = [];
  let oldLine = 1;
  let newLine = 1;
  const push = (kind: DiffLine["kind"], text: string) => {
    if (kind === "same") out.push({ kind, text, oldLine: oldLine++, newLine: newLine++ });
    else if (kind === "del") out.push({ kind, text, oldLine: oldLine++ });
    else out.push({ kind, text, newLine: newLine++ });
  };
  for (const text of a.slice(0, start)) push("same", text);
  for (const [kind, text] of middle) push(kind, text);
  for (const text of a.slice(endA)) push("same", text);
  return out;
}

type Edit = ["same" | "add" | "del", string];
const replaced = (a: string[], b: string[]): Edit[] => [...a.map((text): Edit => ["del", text]), ...b.map((text): Edit => ["add", text])];

function edits(a: string[], b: string[]): Edit[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (!n || !m || max > 50_000) return replaced(a, b);
  const offset = max;
  let v = new Int32Array(2 * max + 2);
  const trace: Int32Array[] = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, MAX_EDITS); d++) {
    trace.push(v.slice());
    const next = v.slice();
    for (let k = -d; k <= d; k += 2) {
      let x = k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1]) ? v[offset + k + 1] : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      next[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    v = next;
    if (found >= 0) break;
  }
  if (found < 0) return replaced(a, b);
  // Walk back through the trace, from the end to the start.
  const out: Edit[] = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const previous = trace[d];
    const k = x - y;
    const down = k === -d || (k !== d && previous[offset + k - 1] < previous[offset + k + 1]);
    const prevK = down ? k + 1 : k - 1;
    const prevX = previous[offset + prevK];
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      out.push(["same", a[--x]]);
      y--;
    }
    if (down) out.push(["add", b[--y]]);
    else out.push(["del", a[--x]]);
  }
  while (x > 0 && y > 0) {
    out.push(["same", a[--x]]);
    y--;
  }
  return out.reverse();
}

/** The changed lines with `context` unchanged ones around them; longer unchanged runs fold. */
export function foldDiff(lines: DiffLine[], context = 3): DiffRow[] {
  const keep = new Uint8Array(lines.length);
  lines.forEach((line, index) => {
    if (line.kind === "same") return;
    for (let at = Math.max(0, index - context); at <= Math.min(lines.length - 1, index + context); at++) keep[at] = 1;
  });
  const rows: DiffRow[] = [];
  let folded = 0;
  lines.forEach((line, index) => {
    if (keep[index]) {
      if (folded) rows.push({ kind: "fold", count: folded });
      folded = 0;
      rows.push(line);
    } else folded++;
  });
  if (folded) rows.push({ kind: "fold", count: folded });
  return rows;
}

/** How many lines a diff adds and removes. */
export function diffStats(lines: DiffLine[]): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const line of lines) {
    if (line.kind === "add") added++;
    else if (line.kind === "del") removed++;
  }
  return { added, removed };
}
