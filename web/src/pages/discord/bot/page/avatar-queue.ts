import { useEffect, useState, useSyncExternalStore, type RefObject } from "react";

/**
 * People's pictures, loaded through the image proxy a few at a time (spec 4.5). The proxy lets one viewer load four
 * images at once and one server sixteen, and a list of fifty people would ask for all of them together. So pictures
 * wait in a queue of our own: three in flight at most, and only for the ones on screen (`loading="lazy"` is not enough,
 * it starts them all). A "slow down" (429) or a busy proxy (503) is not a failure: the letter shows and the picture
 * is asked for again a second later. A 503 can also be a load balancer's during an outage, so after five of them a
 * picture keeps its letter for the tab (security round two, item 2); a 429 is only ever our own proxy's, and is asked
 * again for as long as the picture is on screen. Each address loads once for the tab; every row that shows it shares
 * the answer.
 */

export type AvatarState = { status: "waiting" } | { status: "shown"; url: string } | { status: "letter" };

/** What loading one picture can come back as. */
export type AvatarAnswer = { status: number; blob?: () => Promise<Blob>; type?: string | null };

interface Entry {
  state: AvatarState;
  /** Rows that want it now. A picture nobody waits for any more is not started. */
  wanted: number;
  /** In the queue, or in flight. */
  queued: boolean;
  /** It still has to be asked for: never yet, or a "slow down" said to come back. */
  due: boolean;
  /** Waiting out a "slow down". */
  cooling: boolean;
  /** How many times it was answered "busy" (503). */
  busy: number;
  listeners: Set<() => void>;
}


/** The most times a picture is asked for that is answered "busy" (503): then it keeps its letter. */
export const MOST_BUSY = 5;

/** The only types the proxy sends (it sniffs the bytes). Anything else, SVG above all, is never made into a blob address. */
const RASTER_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"]);

const WAITING: AvatarState = { status: "waiting" };
const LETTER: AvatarState = { status: "letter" };

export class AvatarQueue {
  private readonly entries = new Map<string, Entry>();
  private readonly waiting: string[] = [];
  private running = 0;
  /** The most it has had in flight at once: for tests. */
  peak = 0;
  constructor(
    private readonly load: (src: string) => Promise<AvatarAnswer>,
    private readonly show: (blob: Blob) => string,
    private readonly later: (run: () => void, ms: number) => void = (run, ms) => void setTimeout(run, ms),
    readonly most = 3,
  ) {}

  private entry(src: string): Entry {
    let entry = this.entries.get(src);
    if (!entry) this.entries.set(src, entry = { state: WAITING, wanted: 0, queued: false, due: true, cooling: false, busy: 0, listeners: new Set() });
    return entry;
  }

  state(src: string): AvatarState { return this.entries.get(src)?.state ?? WAITING; }

  subscribe(src: string, listener: () => void): () => void {
    const entry = this.entry(src);
    entry.listeners.add(listener);
    return () => entry.listeners.delete(listener);
  }

  /** A row with this picture came on screen. The answer: stop wanting it (it went off screen, or away). */
  want(src: string): () => void {
    const entry = this.entry(src);
    entry.wanted++;
    if (entry.due && !entry.cooling) this.enqueue(src, entry);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      entry.wanted--;
    };
  }

  private enqueue(src: string, entry: Entry) {
    if (entry.queued) return;
    entry.queued = true;
    this.waiting.push(src);
    this.next();
  }

  private set(entry: Entry, state: AvatarState) {
    entry.state = state;
    for (const listener of entry.listeners) listener();
  }

  private next() {
    while (this.running < this.most && this.waiting.length) {
      const src = this.waiting.shift()!;
      const entry = this.entry(src);
      // Gone off screen before its turn: it waits for the next time it is wanted.
      if (entry.wanted <= 0) { entry.queued = false; continue; }
      this.running++;
      this.peak = Math.max(this.peak, this.running);
      void this.fetch(src, entry).finally(() => { entry.queued = false; this.running--; this.next(); });
    }
  }

  private async fetch(src: string, entry: Entry) {
    try {
      const answer = await this.load(src);
      if (answer.status === 429 || answer.status === 503) {
        // Not an error (a 503 is the proxy being busy, and says retry-after 1 like a 429): the letter for now, and its
        // turn again in a second, if it is still on screen then. The fifth 503 is the last: the letter stays.
        this.set(entry, LETTER);
        if (answer.status === 503 && ++entry.busy >= MOST_BUSY) { entry.due = false; return; }
        entry.cooling = true;
        this.later(() => { entry.cooling = false; if (entry.wanted > 0) this.enqueue(src, entry); }, 1000);
        return;
      }
      entry.due = false;
      if (answer.status < 200 || answer.status > 299 || !answer.blob || !RASTER_TYPES.has((answer.type ?? "").split(";")[0].trim().toLowerCase())) { this.set(entry, LETTER); return; }
      this.set(entry, { status: "shown", url: this.show(await answer.blob()) });
    } catch {
      entry.due = false;
      this.set(entry, LETTER);
    }
  }
}

/** The app's one queue. It sends the viewer's own session (the proxy needs one), never anyone's cookies onward. */
export const avatars = new AvatarQueue(
  async src => {
    const response = await fetch(src, { credentials: "same-origin" });
    return { status: response.status, type: response.headers.get("content-type"), blob: () => response.blob() };
  },
  blob => URL.createObjectURL(blob),
);

/**
 * A picture for a person on screen: waiting (a grey circle of its size), shown, or the letter. `src` is the proxy's
 * address from `avatarUrl`, or null for none. While the element is off screen its picture is not asked for.
 */
export function useAvatar(src: string | null, on: RefObject<Element | null>, queue: AvatarQueue = avatars): AvatarState {
  const state = useSyncExternalStore(
    listener => (src ? queue.subscribe(src, listener) : () => {}),
    () => (src ? queue.state(src) : LETTER),
    () => (src ? WAITING : LETTER),
  );
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const element = on.current;
    if (!src || !element) return;
    if (typeof IntersectionObserver === "undefined") { setSeen(true); return; }
    const observer = new IntersectionObserver(entries => setSeen(entries.some(entry => entry.isIntersecting)), { rootMargin: "200px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [src, on]);
  useEffect(() => (src && seen ? queue.want(src) : undefined), [src, seen, queue]);
  return state;
}
