let releaseSelection: (() => void) | undefined;
let pending: Promise<{ error?: unknown }> = Promise.resolve({});

/** A picker selection is pending even while its translation catalog is loading. */
export function holdLanguageSelection(): void {
  releaseSelection?.();
  pending = new Promise(resolve => { releaseSelection = () => resolve({}); });
}

/** Keep builder submissions behind the account write, including a newer choice queued during a slow write. */
export function trackLanguageSave(save: Promise<unknown>): void {
  pending = save.then(() => ({}), error => ({ error }));
  releaseSelection?.();
  releaseSelection = undefined;
}
export async function waitForLanguageSave(): Promise<void> {
  for (;;) {
    const current = pending;
    const result = await current;
    if (current !== pending) continue;
    if ("error" in result) throw result.error;
    return;
  }
}
