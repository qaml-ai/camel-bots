import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';
import { retrying, transaction, type Db } from '../db.ts';
import { cookieValue, makeTouch, uuid, type Touch } from './policy.ts';

type Config = { db: Db; publicUrl: string; salesUrl: string; salesSecret: string; exportSecret?: string; internalUsers: readonly string[]; fetch?: typeof fetch };
type EventName = 'bot_account_created' | 'bot_created' | 'bot_added_to_server';
const noStore = { 'content-type': 'application/json', 'cache-control': 'no-store' };
const answer = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: noStore });
const token = (value: unknown, pattern: RegExp) => typeof value === 'string' && pattern.test(value) ? value : null;
const CLIENT = /^\d{1,20}\.\d{1,20}$/;
const SESSION = /^\d{1,20}$/;

/** Standard Webhooks wire format, shared with the sales site's existing signed resolver. */
export function signedHeaders(secret: string, body: string, now = Date.now(), id: string = randomUUID()): Record<string, string> {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret) || Buffer.from(secret.slice(6), 'base64').length < 16) throw new Error('Journey signing is not configured');
  const timestamp = String(Math.floor(now / 1000));
  return { 'content-type': 'application/json', 'webhook-id': id, 'webhook-timestamp': timestamp,
    'webhook-signature': `v1,${createHmac('sha256', Buffer.from(secret.slice(6), 'base64')).update(`${id}.${timestamp}.${body}`).digest('base64')}` };
}
export function signatureValid(secret: string, body: string, headers: Headers, now = Date.now()): boolean {
  const id = headers.get('webhook-id'), time = headers.get('webhook-timestamp'), sig = headers.get('webhook-signature');
  if (!id || !/^[A-Za-z0-9_-]{1,100}$/.test(id) || !time || !/^\d{1,12}$/.test(time) || Math.abs(now - Number(time) * 1000) > 300_000 || !sig || sig.length > 1024) return false;
  try {
    const expected = Buffer.from(signedHeaders(secret, body, Number(time) * 1000, id)['webhook-signature']!.slice(3), 'base64');
    return sig.split(/\s+/).slice(0, 10).some(part => {
      if (!part.startsWith('v1,')) return false;
      const given = Buffer.from(part.slice(3), 'base64');
      return given.length === expected.length && timingSafeEqual(expected, given);
    });
  } catch { return false; }
}
async function jsonBody(request: Request): Promise<{ raw: string; value: Record<string, unknown> }> {
  if (request.headers.get('content-type')?.split(';')[0] !== 'application/json') throw new Error('json_required');
  const reader = request.body?.getReader();
  if (!reader) throw new Error('body_required');
  const chunks: Uint8Array[] = []; let size = 0;
  for (;;) {
    const part = await reader.read(); if (part.done) break;
    size += part.value.length;
    if (size > 16_384) { await reader.cancel(); throw new Error('body_too_large'); }
    chunks.push(part.value);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_body');
  return { raw, value };
}

/** First-party only. No Google SDK, tag, API credentials or outbound conversion sender. */
export class BotJourney {
  readonly config: Config;
  private resolving = false;
  constructor(config: Config) {
    const sales = new URL(config.salesUrl);
    if (!(sales.protocol === 'https:' && (sales.hostname === 'camelai.com' || sales.hostname.endsWith('.camelai.com'))) && !['localhost', '127.0.0.1'].includes(sales.hostname)) throw new Error('Untrusted journey resolver');
    signedHeaders(config.salesSecret, '{}');
    if (config.exportSecret) signedHeaders(config.exportSecret, '{}');
    this.config = config;
  }
  visitor(request: Request): string | null {
    const id = cookieValue(request.headers.get('cookie') ?? '', 'camel_attribution_id');
    return uuid(id) ? id.toLowerCase() : null;
  }
  /** Telemetry never changes the outcome of sign-in, publishing or installation. */
  async safely(work: () => Promise<unknown>): Promise<void> {
    try { await retrying(work); } catch (error) {
      const err = error as { message?: string; code?: string; status?: number };
      console.error(JSON.stringify({
        type: 'bot_journey_failed',
        error: String(err?.message ?? error).slice(0, 300),
        ...(err?.code ? { code: err.code } : {}),
        ...(err?.status !== undefined ? { status: err.status } : {}),
      }));
    }
  }
  async resolve(visitor: string, touch: Touch): Promise<void> {
    const body = JSON.stringify({ attribution_id: visitor, touch: {
      page_host: new URL(this.config.publicUrl).hostname, page_path: touch.landing_path,
      referrer_host: touch.referrer_host, campaign: touch.campaign, occurred_at: touch.captured_at,
    } });
    const response = await (this.config.fetch ?? fetch)(new URL('/api/marketing-attribution/resolve', this.config.salesUrl), {
      method: 'POST', headers: signedHeaders(this.config.salesSecret, body), body, signal: AbortSignal.timeout(1500), redirect: 'error',
    });
    if (!response.ok) throw Object.assign(new Error(`Attribution resolver unavailable (${response.status})`), { status: response.status });
    const value = await response.json() as { attribution_id?: string; status?: string; first_touch?: Touch; latest_touch?: Touch | null; latest_ad_touch?: Touch | null };
    if (value.status === 'erased') {
      await this.config.db.query('delete from bot_journey_visitors where visitor_id = $1', [visitor]);
      return;
    }
    if (value.attribution_id !== visitor || !value.first_touch || !Number.isFinite(Date.parse(value.first_touch.captured_at))) throw new Error('Invalid attribution response');
    await transaction(this.config.db, async sql => {
      const updated = await sql.query(`update bot_journey_visitors set
        first_touch = case when first_touch is null or ($2::jsonb->>'captured_at')::timestamptz < (first_touch->>'captured_at')::timestamptz then $2::jsonb else first_touch end,
        latest_touch = case when $3::jsonb is not null and (latest_touch is null or ($3::jsonb->>'captured_at')::timestamptz >= (latest_touch->>'captured_at')::timestamptz) then $3::jsonb else latest_touch end,
        latest_ad_touch = case when $4::jsonb is not null and (latest_ad_touch is null or ($4::jsonb->>'captured_at')::timestamptz >= (latest_ad_touch->>'captured_at')::timestamptz) then $4::jsonb else latest_ad_touch end,
        capture_quality = 'complete', pending_touch = case when pending_touch->>'captured_at' = $5 then null else pending_touch end where visitor_id = $1 returning visitor_id`,
        [visitor, value.first_touch, value.latest_touch ?? null, value.latest_ad_touch ?? null, touch.captured_at]);
      if (!updated.rowCount) return;
      // Only evidence from at/before signup can complete that account's frozen acquisition.
      await sql.query(`update bot_journey_accounts set first_touch = coalesce(first_touch, $2::jsonb),
        signup_touch = case when signup_touch is null and ($3::jsonb->>'captured_at')::timestamptz <= signup_at then $3::jsonb else signup_touch end,
        signup_ad_touch = case when signup_ad_touch is null and ($4::jsonb->>'captured_at')::timestamptz <= signup_at then $4::jsonb else signup_ad_touch end
        where visitor_id = $1 and (acquisition_after is null or ($2::jsonb->>'captured_at')::timestamptz > acquisition_after) and ($2::jsonb->>'captured_at')::timestamptz <= signup_at`, [visitor, value.first_touch, value.latest_touch ?? null, value.latest_ad_touch ?? null]);
      await sql.query(`update bot_journey_events e set payload = e.payload || jsonb_build_object('first_touch', a.first_touch, 'signup_touch', a.signup_touch, 'latest_touch', coalesce(nullif(e.payload->'latest_touch', 'null'::jsonb), a.signup_touch), 'latest_ad_touch', coalesce(nullif(e.payload->'latest_ad_touch', 'null'::jsonb), a.signup_ad_touch), 'capture_quality', 'complete')
        from bot_journey_accounts a where e.user_id = a.user_id and a.visitor_id = $1 and a.first_touch is not null
        and e.sent_at is null and (e.payload->'first_touch' is null or e.payload->'first_touch' = 'null'::jsonb)`, [visitor]);
    });
  }
  /** Retry original touches after a resolver outage, even if the person continues entirely in Discord. */
  async retryPending(): Promise<void> {
    if (this.resolving) return;
    this.resolving = true;
    try {
      const { rows } = await this.config.db.query("select visitor_id, pending_touch from bot_journey_visitors where pending_touch is not null order by updated_at limit 20");
      for (const row of rows) {
        await this.safely(() => this.resolve(row.visitor_id as string, row.pending_touch as Touch));
        await this.config.db.query('update bot_journey_visitors set updated_at = now() where visitor_id = $1', [row.visitor_id]);
      }
    } finally { this.resolving = false; }
  }
  /** A link can leave for Discord before the SPA loads (notably /new?prompt=). */
  async prepareAuth(request: Request): Promise<{ request: Request; cookie: string | null }> {
    const headers = new Headers(request.headers);
    headers.set('origin', new URL(this.config.publicUrl).origin);
    headers.set('content-type', 'application/json');
    headers.set('sec-fetch-site', 'same-origin');
    let page = request.url;
    const referrer = request.headers.get('referer');
    try { if (referrer && new URL(referrer).origin === new URL(this.config.publicUrl).origin) page = referrer; } catch { /* Use the requested page. */ }
    const captured = await this.capture(new Request(new URL('/journey/capture', this.config.publicUrl), {
      method: 'POST', headers, body: JSON.stringify({ page_url: page, referrer }),
    }), null);
    const cookie = captured.headers.get('set-cookie');
    if (!cookie) return { request, cookie: null };
    headers.set('cookie', `${request.headers.get('cookie') ?? ''}; ${cookie.split(';')[0]}`);
    return { request: new Request(request.url, { headers }), cookie };
  }
  async capture(request: Request, user: string | null): Promise<Response> {
    const origin = new URL(this.config.publicUrl).origin;
    if (request.method !== 'POST') return answer({ error: 'post_required' }, 405);
    if (request.headers.get('origin') !== origin || request.headers.get('sec-fetch-site') === 'cross-site') return answer({ error: 'same_origin_required' }, 403);
    let visitor = this.visitor(request);
    const { value } = await jsonBody(request) as { raw: string; value: Record<string, unknown> };
    if (Object.keys(value).some(key => !['page_url', 'referrer', 'ga_client_id', 'ga_session_id', 'arrival_id'].includes(key)) || typeof value.page_url !== 'string') return answer({ error: 'invalid_capture' }, 400);
    const page = new URL(value.page_url);
    if (page.origin !== origin || (value.referrer != null && typeof value.referrer !== 'string')) return answer({ error: 'invalid_capture' }, 400);
    const touch = makeTouch(page, value.referrer as string | null);
    const existing = visitor; visitor ??= randomUUID();
    const client = token(value.ga_client_id, CLIENT);
    const session = token(value.ga_session_id, SESSION);
    await this.config.db.query(`insert into bot_journey_visitors (visitor_id, pending_touch, ga_client_id, ga_session_id)
      values ($1, $2, $3, $4) on conflict (visitor_id) do update set
      pending_touch = coalesce(bot_journey_visitors.pending_touch, excluded.pending_touch),
      ga_client_id = excluded.ga_client_id, ga_session_id = excluded.ga_session_id, updated_at = now()`,
      [visitor, touch, client, session]);
    const identifiable = Object.keys(touch.campaign).length > 0 || touch.referrer_host !== null;
    if (identifiable) await this.config.db.query(`update bot_journey_visitors set
      latest_touch = case when latest_touch is null or ($2::jsonb->>'captured_at')::timestamptz >= (latest_touch->>'captured_at')::timestamptz then $2::jsonb else latest_touch end,
      latest_ad_touch = case when $3 and (latest_ad_touch is null or ($2::jsonb->>'captured_at')::timestamptz >= (latest_ad_touch->>'captured_at')::timestamptz) then $2::jsonb else latest_ad_touch end where visitor_id = $1`,
      [visitor, touch, !!(touch.campaign.gclid || touch.campaign.gbraid || touch.campaign.wbraid)]);
    // A session can predate journey rollout, or its OAuth-time capture can fail.
    // Link its future actions without fabricating a new signup or acquisition.
    if (user) await this.signedIn(user, visitor, false);
    if (user) await this.config.db.query(`update bot_journey_accounts set active_visitor_id = $2,
      conversion_touch = case when $4 then $3::jsonb else conversion_touch end,
      conversion_ad_touch = case when $5 then $3::jsonb else conversion_ad_touch end, ga_client_id = $6, ga_session_id = $7 where user_id = $1`,
      [user, visitor, touch, identifiable, !!(touch.campaign.gclid || touch.campaign.gbraid || touch.campaign.wbraid), client, session]);
    // First contact is resolved before OAuth can leave. Failures keep the original touch for the next retry.
    const pending = (await this.config.db.query('select pending_touch from bot_journey_visitors where visitor_id = $1', [visitor])).rows[0]?.pending_touch as Touch | undefined;
    await this.safely(async () => {
      await this.resolve(visitor!, pending ?? touch);
      if (pending && pending.captured_at !== touch.captured_at) await this.resolve(visitor!, touch);
    });
    if (uuid(value.arrival_id)) await this.config.db.query(`insert into bot_journey_events (event_id, visitor_id, name, payload)
      values ($1, $2, 'bot_builder_arrived', $3) on conflict (event_id) do nothing`,
      [value.arrival_id, visitor, { schema_version: 1, product: 'bots', handoff_id: uuid(page.searchParams.get('camel_bot_handoff')) ? page.searchParams.get('camel_bot_handoff') : null }]);
    const result = answer({ captured: true });
    if (!existing) {
      const url = new URL(this.config.publicUrl);
      const domain = url.hostname === 'camelai.com' || url.hostname.endsWith('.camelai.com') ? '; Domain=camelai.com' : '';
      result.headers.append('set-cookie', `camel_attribution_id=${visitor}; Path=/; Max-Age=7776000; HttpOnly; SameSite=Lax${url.protocol === 'https:' ? '; Secure' : ''}${domain}`);
    }
    return result;
  }
  /** New accounts alone acquire this browser's history. A returning login never rewrites acquisition. */
  async signedIn(user: string, visitor: string | null, isNew: boolean): Promise<void> {
    if (!visitor || !uuid(visitor)) return;
    if (isNew) {
      await this.config.db.query(`insert into bot_journey_accounts (user_id, account_ref, visitor_id, active_visitor_id, acquisition_after, first_touch, signup_touch, signup_ad_touch, conversion_touch, conversion_ad_touch, ga_client_id, ga_session_id, signup_at, is_internal)
        select $1, $2, v.visitor_id, v.visitor_id, previous.boundary,
          case when previous.boundary is null or (v.first_touch->>'captured_at')::timestamptz > previous.boundary then v.first_touch else null end,
          case when previous.boundary is null or (v.latest_touch->>'captured_at')::timestamptz > previous.boundary then v.latest_touch else null end,
          case when previous.boundary is null or (v.latest_ad_touch->>'captured_at')::timestamptz > previous.boundary then v.latest_ad_touch else null end,
          case when previous.boundary is null or (v.latest_touch->>'captured_at')::timestamptz > previous.boundary then v.latest_touch else null end,
          case when previous.boundary is null or (v.latest_ad_touch->>'captured_at')::timestamptz > previous.boundary then v.latest_ad_touch else null end,
          v.ga_client_id, v.ga_session_id, now(), $4
        from bot_journey_visitors v cross join lateral (select max(signup_at) as boundary from bot_journey_accounts where visitor_id = $3 and user_id <> $1) previous
        where v.visitor_id = $3
        on conflict (user_id) do nothing`, [user, randomUUID(), visitor, this.config.internalUsers.includes(user)]);
      await this.milestone(user, 'bot_account_created');
    } else {
      // Existing users can convert too. Their original acquisition is unknown unless it was recorded at signup.
      await this.config.db.query(`insert into bot_journey_accounts (user_id, account_ref, active_visitor_id, signup_at,
          conversion_touch, conversion_ad_touch, ga_client_id, ga_session_id, acquisition_known, is_internal)
        select u.id, $2, v.visitor_id, u.created_at, v.latest_touch, v.latest_ad_touch,
          v.ga_client_id, v.ga_session_id, false, $4 from users u join bot_journey_visitors v on v.visitor_id = $3
        where u.id = $1
        on conflict (user_id) do update set active_visitor_id = excluded.active_visitor_id,
          conversion_touch = excluded.conversion_touch, conversion_ad_touch = excluded.conversion_ad_touch,
          ga_client_id = excluded.ga_client_id, ga_session_id = excluded.ga_session_id,
          is_internal = bot_journey_accounts.is_internal or excluded.is_internal`, [user, randomUUID(), visitor, this.config.internalUsers.includes(user)]);
    }
  }
  async milestoneForBot(bot: string, name: 'bot_created' | 'bot_added_to_server'): Promise<void> {
    const row = (await this.config.db.query(`select owner from app_bots where bot = $1 and exists (select 1 from bot_releases where bot = $1)
      and ($2 = 'bot_created' or exists (select 1 from discord_bindings where bot = $1))`, [bot, name])).rows[0];
    if (row) await this.milestone(row.owner as string, name);
  }
  async milestone(user: string, name: EventName): Promise<void> {
    if (this.config.internalUsers.includes(user)) return;
    await this.config.db.query(`insert into bot_journey_events (event_id, user_id, visitor_id, name, payload)
      select $1, a.user_id, v.visitor_id, $2, jsonb_build_object('schema_version', 2, 'product', 'bots', 'account_ref', a.account_ref,
        'first_touch', a.first_touch, 'signup_touch', a.signup_touch, 'latest_touch', a.conversion_touch,
        'latest_ad_touch', a.conversion_ad_touch, 'capture_quality', case when not a.acquisition_known then 'unavailable' when a.first_touch is null then 'pending' else v.capture_quality end,
        'ga_client_id', a.ga_client_id, 'ga_session_id', a.ga_session_id)
      from bot_journey_accounts a join bot_journey_visitors v on v.visitor_id = a.active_visitor_id
      where a.user_id = $3 and not a.is_internal
      on conflict (user_id, name) do nothing`, [randomUUID(), name, user]);
  }
  /** A signed project can read/ack the outbox. It cannot submit conversions or change event bodies. */
  async export(request: Request): Promise<Response> {
    if (!this.config.exportSecret) return answer({ error: 'export_not_configured' }, 503);
    if (request.method !== 'POST') return answer({ error: 'post_required' }, 405);
    const { raw, value } = await jsonBody(request) as { raw: string; value: Record<string, unknown> };
    if (!signatureValid(this.config.exportSecret, raw, request.headers)) return answer({ error: 'invalid_signature' }, 401);
    if (value.action === 'ack' && Object.keys(value).every(key => ['action', 'event_ids'].includes(key)) && Array.isArray(value.event_ids) && value.event_ids.length <= 100 && value.event_ids.every(uuid)) {
      await this.config.db.query('update bot_journey_events set sent_at = coalesce(sent_at, now()) where event_id = any($1::uuid[]) and user_id is not null and withdrawn_at is null', [value.event_ids]);
      return answer({ acknowledged: value.event_ids });
    }
    if (value.action !== 'list' || Object.keys(value).some(key => !['action', 'limit', 'after'].includes(key)) || (value.after !== undefined && (typeof value.after !== 'string' || !/^\d{1,18}$/.test(value.after))) || (value.limit !== undefined && (!Number.isInteger(value.limit) || Number(value.limit) < 1 || Number(value.limit) > 100))) return answer({ error: 'invalid_export' }, 400);
    const { rows } = await this.config.db.query(`select e.sequence::text, e.event_id, e.name, e.occurred_at,
        jsonb_build_object('schema_version', 2, 'product', 'bots', 'account_ref', e.payload->'account_ref',
          'first_touch', e.payload->'first_touch', 'signup_touch', e.payload->'signup_touch',
          'latest_touch', e.payload->'latest_touch', 'latest_ad_touch', e.payload->'latest_ad_touch',
          'capture_quality', e.payload->'capture_quality', 'ga_client_id', e.payload->'ga_client_id',
          'ga_session_id', e.payload->'ga_session_id') as payload
      from bot_journey_events e join bot_journey_accounts a using (user_id)
      where e.sequence > $3::bigint and e.sent_at is null and e.withdrawn_at is null
        and not a.is_internal and not (a.user_id = any($2::text[]))
      order by e.sequence limit $1`, [value.limit ?? 100, this.config.internalUsers, value.after ?? "0"]);
    return answer({ schema_version: 2, events: rows, next_after: rows.at(-1)?.sequence ?? null });
  }
}
