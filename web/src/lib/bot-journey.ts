/** Only first-party requests. The Google-connected project installs/configures Google's tag separately. */
type JourneyWindow = Window & { gtag?: (...args: unknown[]) => void };
let capturePending: Promise<void> | null = null;
let enabled = false;
let arrival = crypto.randomUUID();
let originalPage = location.href;
let originalReferrer = document.referrer;
const landingPage = originalPage, landingReferrer = originalReferrer;
let hasCaptured = false;
async function googleIdentity(): Promise<Record<string, string>> {
  const client = document.cookie.match(/(?:^|;\s*)_ga=GA\d+\.\d+\.(\d+\.\d+)(?:;|$)/)?.[1];
  const result: Record<string, string> = client ? { ga_client_id: client } : {};
  // The existing tag's supported get API; never parse Google's session-cookie format or invent an ID.
  const id = import.meta.env.VITE_GA4_MEASUREMENT_ID;
  const tag = (window as JourneyWindow).gtag;
  if (!id || !tag) return result;
  await Promise.all(['client_id', 'session_id'].map(key => new Promise<void>(resolve => {
    const timer = setTimeout(resolve, 150);
    tag('get', id, key, (value: unknown) => {
      clearTimeout(timer);
      if (typeof value === 'string' || typeof value === 'number') result[`ga_${key}`] = String(value);
      resolve();
    });
  })));
  return result;
}
export async function flushBotJourney(): Promise<void> {
  if (!enabled) return;
  if (capturePending) { await capturePending; return; }
  const page = hasCaptured ? originalPage : landingPage;
  const referrer = hasCaptured ? originalReferrer : landingReferrer;
  const arrivalId = arrival;
  capturePending = (async () => {
    const identity = await googleIdentity();
    const response = await fetch('/journey/capture', { method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ page_url: page, referrer, arrival_id: arrivalId, ...identity }) });
    if (response.ok && (await response.json()).captured === true) hasCaptured = true;
  })().catch(() => {}).finally(() => { capturePending = null; });
  await capturePending;
}
export async function startBotJourney(subscribe: (capture: () => void) => void): Promise<void> {
  const response = await fetch('/journey/config', { credentials: 'same-origin' }).catch(() => null);
  enabled = response?.ok ? (await response.json()).enabled === true : false;
  if (!enabled) return;
  void flushBotJourney();
  let path = location.pathname + location.search;
  subscribe(() => {
    if (path === location.pathname + location.search) return;
    path = location.pathname + location.search;
    originalReferrer = originalPage; originalPage = location.href; arrival = crypto.randomUUID();
    void (async () => { await capturePending; await flushBotJourney(); })();
  });
}
