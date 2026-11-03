let pending: Promise<{ error?: unknown }> = Promise.resolve({});

/** Keep builder submissions behind the account write, including a newer choice queued during a slow write. */
export function trackLanguageSave(save: Promise<unknown>): void {
  pending = save.then(() => ({}), error => ({ error }));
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
