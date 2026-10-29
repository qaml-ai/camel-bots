// The draw's randomness, pure (no imports, so tests read it directly). Each giveaway gets a key at its start; round r
// of its draws uses the sfc32 generator seeded with the key's four 32-bit words, the last one XORed with r. So a run
// of a draw that has to be redone picks the same people, and tests are exact. Bot code runs in a bare V8 with no
// `crypto`, so the key comes from Math.random (V8 seeds it afresh for each event's process). The key is never shown:
// it proves nothing to members yet (the bot's owner could read it), until a public draw lock (README, Later).
//
// A pick is weighted by entries: with the pool's tickets T, x = floor(random() × T) and the person drawn is the one
// whose running sum of tickets (in user id order) passes x. store.ts's pickEntry does it in SQL, at any size;
// `pickFrom` here is the same rule on a list.

/** A new draw key: 32 hex characters. */
export function newSeed(): string {
  let key = "";
  for (let word = 0; word < 4; word++) key += Math.floor(Math.random() * 2 ** 32).toString(16).padStart(8, "0");
  return key;
}

/** Round `round`'s random numbers (0 to 1) from the key, after 12 warm-up steps. */
export function generator(seed: string, round: number): () => number {
  const words = [0, 8, 16, 24].map(at => parseInt(seed.slice(at, at + 8), 16) >>> 0);
  let a = words[0]!, b = words[1]!, c = words[2]!, d = (words[3]! ^ round) >>> 0;
  const next = (): number => {
    const t = (((a + b) | 0) + d) | 0;
    d = (d + 1) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    c = (c + t) | 0;
    return (t >>> 0) / 4_294_967_296;
  };
  for (let step = 0; step < 12; step++) next();
  return next;
}

/** Where the draw picks from: the pool's tickets in all, and the person whose running sum passes x. */
export interface Pool<P> { tickets(): Promise<number>; pick(x: number): Promise<P | null> }

/**
 * Draw until `need` have won, going on from where an earlier run stopped: `saved` people drawn so far in this round,
 * `won` of them winners. One random number per person drawn, so a resumed round skips `saved` of them first and then
 * picks exactly what an uncut run would. `decide` checks and saves each person drawn (true: they won), and takes
 * them out of the pool; null when it couldn't decide (Discord said wait): nothing is saved and the run stops, so the
 * next run draws the same person again. `stop` says the run must stop now (time is short). True when the round is
 * drawn (enough won, or nobody is left), false when it stopped.
 */
export async function drawPeople<P>(random: () => number, saved: number, won: number, need: number, pool: Pool<P>, decide: (person: P) => Promise<boolean | null>, stop: () => boolean): Promise<boolean> {
  for (let skip = 0; skip < saved; skip++) random();
  for (let wins = won; wins < need;) {
    if (stop()) return false;
    const tickets = await pool.tickets();
    const person = tickets > 0 ? await pool.pick(Math.floor(random() * tickets)) : null;
    if (!person) return true;
    const decided = await decide(person);
    if (decided === null) return false;
    if (decided) wins++;
  }
  return true;
}

/** The entry whose running sum of tickets passes `x` (entries in user id order, as the SQL orders them). */
export function pickFrom<E extends { user: string; tickets: number }>(entries: readonly E[], x: number): E | null {
  let upto = 0;
  for (const entry of [...entries].sort((p, q) => (p.user < q.user ? -1 : p.user > q.user ? 1 : 0))) {
    upto += entry.tickets;
    if (upto > x) return entry;
  }
  return null;
}
