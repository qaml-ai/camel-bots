/** Browser and server use the same small allowlist. Never collect prompts, tokens or resource names. */
export type Consent = 'granted' | 'denied' | 'unknown';
export const campaignKeys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'gclid', 'gbraid', 'wbraid', 'gad_source'] as const;
export const uuid = (value: unknown): value is string => typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
export function cookieValue(raw: string, name: string): string | null {
  const parts = raw.split(';').map(part => part.trim()).filter(part => part.startsWith(`${name}=`));
  return parts.length === 1 ? parts[0]!.slice(name.length + 1) : null;
}
export function consent(raw: string, name: string, gpc = false): Consent {
  const value = cookieValue(raw, name);
  return gpc ? 'denied' : value === 'granted' || value === 'denied' ? value : 'unknown';
}
export function botPath(path: string): string {
  if (path === '/' || path === '/new' || path === '/chat') return path;
  if (/^\/bots\/[^/]+(?:\/.*)?$/.test(path)) return '/bots/:bot_id';
  return '/*';
}
export function campaign(url: URL): Record<string, string> {
  return Object.fromEntries(campaignKeys.flatMap(key => {
    const value = url.searchParams.get(key);
    return value && /^[\x20-\x7e]{1,200}$/.test(value) && !/@|%40|art_|bearer\s|https?:\/\//i.test(value) ? [[key, value]] : [];
  }));
}
export type Touch = { landing_page: string; landing_path: string; page_type: string; referrer_host: string | null; source: string; medium: string; captured_at: string; campaign: Record<string, string> };
export function makeTouch(page: URL, referrer: string | null, now = Date.now()): Touch {
  let host: string | null = null;
  try { host = referrer ? new URL(referrer).hostname : null; } catch { /* Unknown stays absent. */ }
  if (host && (host === 'camelai.com' || host.endsWith('.camelai.com') || host === 'camelai.dev')) host = null;
  const fields = campaign(page);
  const paid = !!(fields.gclid || fields.gbraid || fields.wbraid);
  const organic = host && /(^|\.)(google\.[a-z.]+|bing\.com|duckduckgo\.com|search\.yahoo\.com)$/.test(host);
  const source = fields.utm_source ?? (paid ? 'google' : organic ? host!.includes('google.') ? 'google' : host!.includes('bing.') ? 'bing' : host! : host ?? 'direct');
  const medium = fields.utm_medium ?? (paid ? 'cpc' : fields.utm_source ? 'campaign' : organic ? 'organic' : host ? 'referral' : 'none');
  const path = botPath(page.pathname);
  return { landing_page: `${page.origin}${path}`, landing_path: path, page_type: 'bot_builder', referrer_host: host,
    source, medium, captured_at: new Date(now).toISOString(), campaign: fields };
}
