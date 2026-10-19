import { afterEach, expect, it, vi } from 'vitest';

function browser(captureAllowed = false, gpc = false) {
  const elements: any[] = [];
  const writes: string[] = [];
  const cookies = new Map<string, string>();
  const document: any = {
    referrer: 'https://camelai.com/discord', activeElement: { focus: vi.fn() },
    getElementById: (id: string) => elements.find(element => element.id === id && !element.removed),
    createElement: (tag: string) => {
      const handlers = new Map<string, () => void>();
      const element: any = { tag, style: {}, children: [], setAttribute: vi.fn(), showModal: vi.fn(),
        append: (...children: any[]) => element.children.push(...children),
        addEventListener: (name: string, callback: () => void) => handlers.set(name, callback),
        close: () => handlers.get('close')?.(), remove: () => { element.removed = true; } };
      elements.push(element); return element;
    },
    body: { append: vi.fn() },
  };
  Object.defineProperty(document, 'cookie', {
    get: () => [...cookies].map(([name, value]) => `${name}=${value}`).join('; '),
    set: (value: string) => {
      writes.push(value); const pair = value.split(';')[0]!; const index = pair.indexOf('=');
      const name = pair.slice(0, index), choice = pair.slice(index + 1);
      if (value.includes('Max-Age=0')) cookies.delete(name); else cookies.set(name, choice);
    },
  });
  vi.stubGlobal('document', document);
  vi.stubGlobal('location', { href: 'https://bots.camelai.com/new', pathname: '/new', search: '', hostname: 'bots.camelai.com', protocol: 'https:' });
  vi.stubGlobal('navigator', { globalPrivacyControl: gpc });
  vi.stubGlobal('window', new EventTarget());
  const fetch = vi.fn(async (url: string) => new Response(JSON.stringify(url === '/journey/config'
    ? { enabled: true } : { captured: captureAllowed || cookies.get('camel_ads_consent') === 'granted', advertising_allowed: captureAllowed || cookies.get('camel_ads_consent') === 'granted' })));
  vi.stubGlobal('fetch', fetch);
  return { elements, writes, fetch };
}

afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

it('a native dialog receives Allow, shares only the advertising choice, and retries capture without GA4 identity', async () => {
  const page = browser();
  const { startBotJourney } = await import('./bot-journey');
  await startBotJourney(() => {});
  const dialog = page.elements.find(element => element.tag === 'dialog');
  expect(dialog.showModal).toHaveBeenCalledOnce();
  expect(dialog.style.pointerEvents).toBe('auto');
  page.elements.find(element => element.textContent === 'Allow measurement').onclick();
  await vi.waitFor(() => expect(page.fetch).toHaveBeenCalledTimes(3));
  expect(dialog.removed).toBe(true);
  expect(page.writes.some(value => value.startsWith('camel_ads_consent=granted;') && value.includes('Domain=camelai.com'))).toBe(true);
  expect(page.writes.some(value => value.startsWith('camel_consent='))).toBe(false);
  const requests = page.fetch.mock.calls as unknown as [string, RequestInit][];
  expect(JSON.parse(String(requests.at(-1)![1].body))).not.toHaveProperty('ga_client_id');
});

it.each([[true, false], [false, true]])('does not automatically prompt when allowed=%s or GPC=%s', async (allowed, gpc) => {
  const page = browser(allowed, gpc);
  const { startBotJourney } = await import('./bot-journey');
  await startBotJourney(() => {});
  expect(page.elements.some(element => element.tag === 'dialog')).toBe(false);
});

it('Decline closes the dialog and sends the shared advertising refusal', async () => {
  const page = browser();
  const { startBotJourney } = await import('./bot-journey');
  await startBotJourney(() => {});
  const dialog = page.elements.find(element => element.tag === 'dialog');
  page.elements.find(element => element.textContent === 'Decline').onclick();
  await vi.waitFor(() => expect(page.fetch).toHaveBeenCalledTimes(3));
  expect(dialog.removed).toBe(true);
  expect(page.writes.some(value => value.startsWith('camel_ads_consent=denied;'))).toBe(true);
});
