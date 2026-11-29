// Only cache completed Discord answers. A Worker isolate can serve several requests,
// but their in-flight fetches and database connections belong to individual requests.
export class VerdictCache<T = boolean> {
  private readonly entries = new Map<string, { value: T; until: number }>();
  readonly ttlMs: number;
  constructor(ttlMs: number) { this.ttlMs = ttlMs; }

  get(key: string): T | undefined {
    const entry = this.entries.get(key);
    if (entry && entry.until > Date.now()) return entry.value;
    this.entries.delete(key);
    return undefined;
  }

  set(key: string, value: T, ttlMs = this.ttlMs) {
    this.entries.delete(key);
    if (this.entries.size >= 4096) this.entries.delete(this.entries.keys().next().value!);
    this.entries.set(key, { value, until: Date.now() + ttlMs });
  }
}
