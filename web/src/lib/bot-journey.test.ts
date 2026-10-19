import { afterEach, beforeEach, expect, test, vi } from 'vitest';

const createElement = vi.fn();
const captures: Record<string, unknown>[] = [];
let trackingEnabled = true;
let navigate: (() => void) | undefined;

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('VITE_GA4_MEASUREMENT_ID', '');
  captures.length = 0;
  trackingEnabled = true;
  navigate = undefined;
  createElement.mockReset();
  vi.stubGlobal('location', new URL('https://bots.camelai.com/new?gclid=browser-click'));
  vi.stubGlobal('document', {
    referrer: 'https://camelai.com/discord',
    cookie: 'camel_consent=denied; camel_ads_consent=denied; _ga=GA1.1.123.456',
    createElement,
  });
  vi.stubGlobal('navigator', { globalPrivacyControl: true });
  vi.stubGlobal('window', {});
  vi.stubGlobal('fetch', vi.fn(async (url: string, options?: RequestInit) => {
    if (url === '/journey/config') return new Response(JSON.stringify({ enabled: trackingEnabled }));
    expect(url).toBe('/journey/capture');
    captures.push(JSON.parse(String(options?.body)));
    return new Response(JSON.stringify({ captured: true }));
  }));
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

test('captures automatically without reading permission choices or mounting consent controls', async () => {
  const { startBotJourney } = await import('./bot-journey');
  await startBotJourney(callback => { navigate = callback; });
  await vi.waitFor(() => expect(captures).toHaveLength(1));
  expect(captures[0]).toMatchObject({
    page_url: 'https://bots.camelai.com/new?gclid=browser-click',
    referrer: 'https://camelai.com/discord', ga_client_id: '123.456',
  });
  expect(createElement).not.toHaveBeenCalled();
  vi.stubGlobal('location', new URL('https://bots.camelai.com/bots/example'));
  navigate!();
  await vi.waitFor(() => expect(captures).toHaveLength(2));
  expect(captures[1].page_url).toBe('https://bots.camelai.com/bots/example');
  expect(captures[1].arrival_id).not.toBe(captures[0].arrival_id);
  expect(captures[1].referrer).toBe(captures[0].page_url);
  expect(createElement).not.toHaveBeenCalled();
});

test('the tracking feature flag still stops capture when disabled', async () => {
  trackingEnabled = false;
  const { startBotJourney, flushBotJourney } = await import('./bot-journey');
  await startBotJourney(callback => { navigate = callback; });
  await flushBotJourney();
  expect(captures).toEqual([]);
  expect(navigate).toBeUndefined();
  expect(createElement).not.toHaveBeenCalled();
});
