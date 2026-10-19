/** Only first-party requests. The Google-connected project installs/configures Google's tag separately. */
type JourneyWindow = Window & { gtag?: (...args: unknown[]) => void };
let capturePending: Promise<void> | null = null;
let enabled = false;
let advertisingAllowed = false;
let generation = 0;
let arrival = crypto.randomUUID();
let originalPage = location.href;
let originalReferrer = document.referrer;
const landingPage = originalPage, landingReferrer = originalReferrer;
let hasCaptured = false;
const choice = (name: string) => {
  const values = document.cookie.split(';').map(value => value.trim()).filter(value => value.startsWith(`${name}=`));
  return values.length === 1 ? values[0]!.slice(name.length + 1) : undefined;
};
const gpc = () => (navigator as Navigator & { globalPrivacyControl?: boolean }).globalPrivacyControl === true;
function setChoice(name: string, value: string) {
  const domain = location.hostname === 'camelai.com' || location.hostname.endsWith('.camelai.com') ? '; Domain=camelai.com' : '';
  if (domain) document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Lax${location.protocol === 'https:' ? '; Secure' : ''}`;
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
    if (response.ok) {
      const answer = await response.json();
      if (answer.captured === true) hasCaptured = true;
      advertisingAllowed = answer.advertising_allowed === true;
    }
  })().catch(() => {}).finally(() => { capturePending = null; });
  await capturePending;
}
/** Shared choices work across camelAI subdomains. Either can be changed later from Privacy choices. */
function preferences() {
  document.getElementById('camel-journey-preferences')?.remove();
  const opener = document.activeElement as HTMLElement | null;
  const panel = document.createElement('dialog'); panel.id = 'camel-journey-preferences';
  panel.setAttribute('aria-labelledby', 'camel-ads-heading');
  Object.assign(panel.style, { padding: '24px', maxWidth: '380px', width: 'calc(100% - 32px)', border: '1px solid #777',
    borderRadius: '12px', background: 'Canvas', color: 'CanvasText', font: '14px system-ui', pointerEvents: 'auto' });
  const title = document.createElement('h2'); title.id = 'camel-ads-heading'; title.textContent = 'Advertising measurement';
  const intro = document.createElement('p'); intro.textContent = gpc()
    ? 'Your browser privacy signal blocks advertising measurement.'
    : 'Allow camelAI to share confirmed product actions and ad-click information with Google to measure advertising results? Your choice applies across our sites.';
  const policy = document.createElement('a'); policy.href = 'https://camelai.com/privacy-policy'; policy.target = '_blank'; policy.rel = 'noopener'; policy.textContent = 'Privacy policy';
  panel.append(title, intro, policy);
  const buttons = document.createElement('div'); buttons.style.marginTop = '16px';
  for (const [value, text] of [['denied', 'Decline'], ['granted', 'Allow measurement']] as const) {
    const button = document.createElement('button'); button.type = 'button'; button.textContent = text;
    Object.assign(button.style, { padding: '10px 14px', marginRight: '8px', border: '1px solid #888', borderRadius: '6px', cursor: 'pointer' });
    button.disabled = gpc() && value === 'granted';
    button.onclick = () => {
      setChoice('camel_ads_consent', value); generation++;
      window.dispatchEvent(new Event('camel:consent-changed'));
      panel.close();
    };
    buttons.append(button);
  }
  const close = document.createElement('button'); close.type = 'button'; close.textContent = 'Close'; close.onclick = () => panel.close(); buttons.append(close);
  panel.append(buttons);
  panel.addEventListener('close', () => { panel.remove(); opener?.focus(); }, { once: true });
  document.body.append(panel); panel.showModal();
}
export async function startBotJourney(subscribe: (capture: () => void) => void): Promise<void> {
  const response = await fetch('/journey/config', { credentials: 'same-origin' }).catch(() => null);
  enabled = response?.ok ? (await response.json()).enabled === true : false;
  if (!enabled) return;
  const link = document.createElement('button'); link.type = 'button'; link.textContent = 'Privacy choices'; link.onclick = preferences;
  Object.assign(link.style, { position: 'fixed', bottom: '4px', left: '8px', font: '11px system-ui', zIndex: '999', textDecoration: 'underline' });
  document.body.append(link);
  await flushBotJourney();
  if (!gpc() && !advertisingAllowed && !choice('camel_ads_consent')) preferences();
  let path = location.pathname + location.search;
  subscribe(() => {
    if (path === location.pathname + location.search) return;
    path = location.pathname + location.search;
    originalReferrer = originalPage; originalPage = location.href; arrival = crypto.randomUUID();
    void (async () => { await capturePending; await flushBotJourney(); })();
  });
  window.addEventListener('camel:consent-changed', () => { void (async () => { await capturePending; await flushBotJourney(); })(); });
}
