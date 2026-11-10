type Saved = { error?: unknown; retry?: () => Promise<unknown> };
let releaseSelection: (() => void) | undefined;
let pending: Promise<Saved> = Promise.resolve({});

/** A picker selection is pending even while its translation catalog is loading. */
export function holdLanguageSelection(): void {
  releaseSelection?.();
  pending = new Promise(resolve => { releaseSelection = () => resolve({}); });
}

function run(save: () => Promise<unknown>): Promise<Saved> {
  return save().then(() => ({}), error => ({ error, retry: save }));
}

/** Keep builder submissions behind the account write, including a newer choice queued during a slow write. */
export function trackLanguageSave(save: () => Promise<unknown>): void {
  pending = run(save);
  releaseSelection?.();
  releaseSelection = undefined;
}

/**
 * A turn never starts in the old language: when the newest save failed, this tries it once more and throws if that
 * fails too. Nothing else retries it, so without this one failed save would fail every later turn.
 */
export async function waitForLanguageSave(): Promise<void> {
  let retried = false;
  for (;;) {
    const current = pending;
    const result = await current;
    if (current !== pending) continue;
    if (!("error" in result)) return;
    if (retried || !result.retry) throw result.error;
    retried = true;
    pending = run(result.retry);
  }
}
