/** Only first-party requests. The Google-connected project installs/configures Google's tag separately. */
type JourneyWindow = Window & { gtag?: (...args: unknown[]) => void };
let capturePending: Promise<void> | null = null;
let enabled = false;
let generation = 0;
let arrival = crypto.randomUUID();
let originalPage = location.href;
let originalReferrer = document.referrer;
const landingPage = originalPage, landingReferrer = originalReferrer;
let hasCaptured = false;
const choice = (name: string) => document.cookie.split(';').map(value => value.trim()).find(value => value.startsWith(`${name}=`))?.slice(name.length + 1);
const gpc = () => (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
function setChoice(name: string, value: string) {
  const domain = location.hostname === 'camelai.com' || location.hostname.endsWith('.camelai.com') ? '; Domain=camelai.com' : '';
  document.cookie = `${name}=${value}; Path=/; Max-Age=15552000; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}${domain}`;
}
async function googleIdentity(): Promise<Record<string, string>> {
  if (choice('camel_consent') !== 'granted' || gpc()) return {};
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
  const currentGeneration = generation;
  const page = hasCaptured ? originalPage : landingPage;
  const referrer = hasCaptured ? originalReferrer : landingReferrer;
  const arrivalId = arrival;
  capturePending = (async () => {
    const identity = await googleIdentity();
    if (generation !== currentGeneration) return;
    const response = await fetch('/journey/capture', { method: 'POST', credentials: 'same-origin', keepalive: true,
      headers: { 'content-type': 'application/json' }, signal: AbortSignal.timeout(4000),
      body: JSON.stringify({ page_url: page, referrer, arrival_id: arrivalId, ...identity }) });
    if (response.ok && (await response.json()).captured === true) hasCaptured = true;
  })().catch(() => {}).finally(() => { capturePending = null; });
  await capturePending;
}
/** Shared choices work across camelAI subdomains. Either can be changed later from Privacy choices. */
function preferences() {
  const previous = document.getElementById('camel-journey-preferences'); previous?.remove();
  const panel = document.createElement('section'); panel.id = 'camel-journey-preferences';
  panel.setAttribute('aria-label', 'Privacy choices');
  Object.assign(panel.style, { position: 'fixed', bottom: '12px', right: '12px', zIndex: '1000', padding: '16px', maxWidth: '340px', border: '1px solid #999', borderRadius: '8px', background: 'Canvas', color: 'CanvasText', font: '14px system-ui' });
  const intro = document.createElement('p'); intro.textContent = 'Choose whether camelAI can measure product usage and advertising results. Your choices apply across our sites.'; panel.append(intro);
  for (const [name, label] of [['camel_consent', 'Product analytics'], ['camel_ads_consent', 'Advertising measurement']] as const) {
    const row = document.createElement('p'); row.append(`${label}: `);
    for (const [value, text] of [['granted', 'Allow'], ['denied', 'Decline']] as const) {
      const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
      button.style.margin = '4px'; button.style.textDecoration = 'underline';
      button.disabled = gpc() && value === 'granted';
      button.setAttribute('aria-pressed', String(choice(name) === value));
      button.onclick = () => {
        setChoice(name, value); generation++;
        // Refusal is sent after any in-flight capture so it wins. Consent changes carry no new arrival.
        void (async () => { await capturePending; await flushBotJourney(); })();
        window.dispatchEvent(new Event('camel:consent-changed')); preferences();
      };
      row.append(button);
    }
    panel.append(row);
  }
  const close = document.createElement('button'); close.type = 'button'; close.textContent = 'Done'; close.onclick = () => panel.remove(); panel.append(close);
  document.body.append(panel);
}
export async function startBotJourney(subscribe: (capture: () => void) => void): Promise<void> {
  const response = await fetch('/journey/config', { credentials: 'same-origin' }).catch(() => null);
  enabled = response?.ok ? (await response.json()).enabled === true : false;
  if (!enabled) return;
  const link = document.createElement('button'); link.type = 'button'; link.textContent = 'Privacy choices'; link.onclick = preferences;
  Object.assign(link.style, { position: 'fixed', bottom: '4px', left: '8px', font: '11px system-ui', zIndex: '999', textDecoration: 'underline' });
  document.body.append(link);
  if (!choice('camel_consent') || !choice('camel_ads_consent')) preferences();
  void flushBotJourney();
  let path = location.pathname + location.search;
  subscribe(() => {
    if (path === location.pathname + location.search) return;
    path = location.pathname + location.search;
    originalReferrer = originalPage; originalPage = location.href; arrival = crypto.randomUUID();
    void (async () => { await capturePending; await flushBotJourney(); })();
  });
  window.addEventListener('camel:consent-changed', () => { void (async () => { await capturePending; await flushBotJourney(); })(); });
}
