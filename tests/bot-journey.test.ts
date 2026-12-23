import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { migrate, type Db } from '../src/db.ts';
import { Auth } from '../src/api/auth.ts';
import { createApi, type ApiConfig } from '../src/api/api.ts';
import { BotJourney, signedHeaders, signatureValid } from '../src/journey/journey.ts';
import { botPath, campaign, cookieValue, makeTouch, type Touch } from '../src/journey/policy.ts';

const secret = `whsec_${Buffer.from('public-test-key-never-use-in-production').toString('base64')}`;
let pg: PGlite, db: Db, journey: BotJourney;
const touches = new Map<string, Touch[]>();
let offline = false;
before(async () => {
  pg = new PGlite();
  const query = async (sql: string, params?: unknown[]) => {
    if (params) { const result = await pg.query(sql, params); return { rows: result.rows, rowCount: result.affectedRows }; }
    const results = await pg.exec(sql); const result = results.at(-1)!;
    return { rows: result.rows, rowCount: result.affectedRows };
  };
  db = { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
  await migrate(db);
  journey = new BotJourney({ db, publicUrl: 'https://bots.camelai.com', salesUrl: 'https://camelai.com', salesSecret: secret,
    exportSecret: secret, internalUsers: ['staff'], fetch: async (_url, options) => {
      if (offline) throw new Error('network_down');
      assert.equal(signatureValid(secret, String(options!.body), new Headers(options!.headers)), true);
      const input = JSON.parse(String(options!.body));
      const touch = input.touch;
      const entry = makeTouch(new URL(`https://${touch.page_host}${touch.page_path}?${new URLSearchParams(touch.campaign)}`),
        touch.referrer_host ? `https://${touch.referrer_host}/` : null, Date.parse(touch.occurred_at));
      const all = [...touches.get(input.attribution_id) ?? [], entry].sort((a, b) => a.captured_at.localeCompare(b.captured_at));
      touches.set(input.attribution_id, all);
      return new Response(JSON.stringify({ attribution_id: input.attribution_id, first_touch: all[0],
        latest_touch: all.filter(item => Object.keys(item.campaign).length || item.referrer_host).at(-1) ?? null,
        latest_ad_touch: all.filter(item => item.campaign.gclid || item.campaign.gbraid || item.campaign.wbraid).at(-1) ?? null }));
    } });
});
after(async () => { await pg?.close(); });
beforeEach(async () => {
  offline = false; touches.clear();
  await db.query('truncate bot_journey_events, bot_journey_accounts, bot_journey_visitors cascade');
  await db.query("insert into users (id, name) values ('one', 'One'), ('two', 'Two'), ('staff', 'Staff') on conflict do nothing");
});
const cookies = (id: string | null) => id ? `camel_attribution_id=${id}` : '';
const request = (id: string | null, url = 'https://bots.camelai.com/', extra: Record<string, unknown> = {}) =>
  new Request('https://bots.camelai.com/journey/capture', { method: 'POST', headers: {
    origin: 'https://bots.camelai.com', cookie: cookies(id), 'content-type': 'application/json',
  }, body: JSON.stringify({ page_url: url, referrer: null, arrival_id: randomUUID(), ...extra }) });
const exportRequest = (value: unknown, signing = secret) => {
  const body = JSON.stringify(value);
  return new Request('https://bots.camelai.com/journey/conversions', { method: 'POST', body, headers: signedHeaders(signing, body) });
};
const exported = async () => (await (await journey.export(exportRequest({ action: 'list' }))).json()).events;

test('all production migrations apply, first touch survives a later ad and event retries deduplicate per account', async () => {
  const visitor = randomUUID();
  touches.set(visitor, [makeTouch(new URL('https://camelai.com/'), 'https://github.com/qaml-ai', Date.now() - 60_000)]);
  await journey.capture(request(visitor, 'https://bots.camelai.com/new?gclid=test-click&utm_campaign=discord'), null);
  await journey.signedIn('one', visitor, true);
  await journey.milestone('one', 'bot_created');
  await journey.milestone('one', 'bot_created');
  await journey.milestone('one', 'bot_added_to_server');
  const events = await exported();
  assert.deepEqual(events.map((e: { name: string }) => e.name), ['bot_account_created', 'bot_created', 'bot_added_to_server']);
  assert.equal(events[0].payload.first_touch.source, 'github.com');
  assert.equal(events[0].payload.latest_touch.campaign.gclid, 'test-click');
  assert.match(events[0].payload.account_ref, /^[0-9a-f-]{36}$/);
  assert.equal(JSON.stringify(events).includes('"user_id"'), false);
  const before = events[0].payload.first_touch;
  await journey.signedIn('one', visitor, false);
  await journey.capture(request(visitor, 'https://bots.camelai.com/?utm_source=later'), 'one');
  assert.deepEqual((await exported())[0].payload.first_touch, before);
  await journey.export(exportRequest({ action: 'ack', event_ids: [events[0].event_id] }));
  assert.equal((await exported()).length, 2);
});

test('OAuth entry captures before redirect and carries a new shared cookie without copying prompt text', async () => {
  const entry = new Request('https://bots.camelai.com/new?prompt=private-idea&gclid=ad-click', { headers: {
    cookie: cookies(null), 'sec-fetch-site': 'cross-site', referer: 'https://google.com/',
  } });
  const prepared = await journey.prepareAuth(entry);
  assert.match(prepared.cookie!, /Domain=camelai.com/);
  assert.match(prepared.cookie!, /HttpOnly/);
  assert.match(prepared.cookie!, /Secure/);
  const visitor = journey.visitor(prepared.request)!;
  await journey.signedIn('one', visitor, true);
  const events = await exported();
  assert.equal(events[0].payload.first_touch.campaign.gclid, 'ad-click');
  assert.equal(JSON.stringify(events).includes('private-idea'), false);
});

test('the real Discord OAuth state restores attribution when the callback has no visitor cookie; cancellation creates no conversion', async t => {
  const auth = new Auth({ db, journey, publicUrl: 'https://bots.camelai.com', clientId: 'test-app', clientSecret: 'public-test-secret', sessionSecret: 'public-session-test-secret-at-least-32-characters' });
  const api = createApi({ auth, journey, publicUrl: 'https://bots.camelai.com', discord: { clientId: 'test-app', clientSecret: 'public-test-secret' },
    bots: {} as ApiConfig['bots'], ideas: {} as ApiConfig['ideas'], directory: {} as ApiConfig['directory'] });
  const redirect = await api(new Request('https://bots.camelai.com/auth/discord?next=/new&ref=Nav-Login&gclid=oauth-click', { headers: { cookie: cookies(null) } }));
  assert.equal(redirect!.status, 302);
  assert.equal(redirect!.headers.get('cache-control'), 'no-store');
  assert.match(redirect!.headers.get('set-cookie')!, /camel_attribution_id=/);
  const authorization = new URL(redirect!.headers.get('location')!);
  const waiting = (await db.query('select next, idea_ref, journey_visitor_id from oauth_states where state = $1', [authorization.searchParams.get('state')])).rows[0];
  assert.equal(waiting.next, '/new');
  assert.equal(waiting.idea_ref, 'nav-login');
  assert.ok(waiting.journey_visitor_id);
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = async input => {
    const url = String(input);
    if (url.endsWith('/oauth2/token')) return new Response(JSON.stringify({ access_token: 'public-test-token', expires_in: 3600 }));
    if (url.endsWith('/users/@me')) return new Response(JSON.stringify({ id: 'oauth-user', username: 'test-user' }));
    throw new Error('Unexpected test fetch');
  };
  const callback = new URL(`https://bots.camelai.com/auth/discord/callback?state=${authorization.searchParams.get('state')}&code=public-code`);
  // Back in the browser it started in: its start cookie, without the visitor's.
  const started = auth.startCookie(authorization.toString())!.split(';')[0]!;
  const signed = await auth.finish(callback, new Request(callback, { headers: { cookie: started } }));
  assert.ok(!signed.held);
  assert.equal(signed.isNew, true);
  assert.equal(signed.ref, 'nav-login');
  assert.equal((await db.query('select signup_ref from users where id = $1', [signed.user.id])).rows[0].signup_ref, 'nav-login');
  assert.equal((await exported())[0].payload.latest_ad_touch.campaign.gclid, 'oauth-click');
  const before = (await exported()).length;
  const cancelled = new URL('https://bots.camelai.com/auth/discord/callback?error=access_denied');
  await assert.rejects(auth.finish(cancelled, new Request(cancelled)), /cancelled/);
  assert.equal((await exported()).length, before);
});

test('the sign-in route keeps clean link sources when journey tracking is off', async () => {
  const auth = new Auth({ db, publicUrl: 'https://bots.camelai.com', clientId: 'test-app', clientSecret: 'public-test-secret', sessionSecret: 'public-session-test-secret-at-least-32-characters' });
  const api = createApi({ auth, publicUrl: 'https://bots.camelai.com', discord: { clientId: 'test-app', clientSecret: 'public-test-secret' },
    bots: {} as ApiConfig['bots'], ideas: {} as ApiConfig['ideas'], directory: {} as ApiConfig['directory'] });
  for (const [ref, expected] of [['Footer-Login', 'footer-login'], ['a/b', null]]) {
    const redirect = await api(new Request(`https://bots.camelai.com/auth/discord?ref=${encodeURIComponent(ref!)}&prompt=not-an-idea`));
    assert.equal(redirect!.status, 302);
    assert.equal(redirect!.headers.get('cache-control'), 'no-store');
    // No visitor cookie; only the one marking the browser the sign-in started in (src/api/auth.ts startCookie).
    assert.deepEqual(redirect!.headers.getSetCookie().map(cookie => cookie.split('=')[0]!.replace(/_[\w-]{16}$/, '_<state>')), ['__Host-camel_signin_<state>']);
    const state = new URL(redirect!.headers.get('location')!).searchParams.get('state');
    const waiting = (await db.query('select idea_ref, idea_prompt, journey_visitor_id from oauth_states where state = $1', [state])).rows[0];
    assert.deepEqual(waiting, { idea_ref: expected, idea_prompt: null, journey_visitor_id: null });
  }
});

test('a draft cannot count as created, and a released bot cannot count as installed until a real binding exists', async () => {
  const visitor = randomUUID(); await journey.capture(request(visitor), null); await journey.signedIn('one', visitor, true);
  const bot = `test-bot-${randomUUID()}`;
  await db.query("insert into discord_bots (bot, name) values ($1, 'test-bot')", [bot]);
  await db.query("insert into app_bots (bot, owner) values ($1, 'one')", [bot]);
  await journey.milestoneForBot(bot, 'bot_created'); await journey.milestoneForBot(bot, 'bot_added_to_server');
  assert.equal((await exported()).length, 1);
  await db.query("insert into bot_versions (bot, version, script, manifest) values ($1, 1, 'test', '{}')", [bot]);
  await db.query('insert into bot_releases (bot, version) values ($1, 1)', [bot]);
  await journey.milestoneForBot(bot, 'bot_created'); await journey.milestoneForBot(bot, 'bot_added_to_server');
  assert.equal((await exported()).length, 2);
  await db.query("insert into discord_bindings (guild, bot, channels) values ('test-guild', $1, '{test-channel}')", [bot]);
  await journey.milestoneForBot(bot, 'bot_added_to_server'); await journey.milestoneForBot(bot, 'bot_added_to_server');
  assert.equal((await exported()).length, 3);
});

test('capture and milestones work with no permission cookies or legacy declined choices', async () => {
  for (const legacy of ['', '; camel_consent=denied; camel_ads_consent=denied', '; camel_consent=unknown; camel_ads_consent=unknown']) {
    const visitor = randomUUID();
    const capture = request(visitor, 'https://bots.camelai.com/?gclid=automatic-click');
    capture.headers.set('cookie', cookies(visitor) + legacy);
    capture.headers.set('sec-gpc', '1');
    assert.equal((await journey.capture(capture, null)).status, 200);
    await journey.signedIn('one', visitor, false);
    await journey.milestone('one', 'bot_created');
    const events = await exported();
    assert.equal(events.length, 1);
    assert.equal(events[0].payload.schema_version, 2);
    assert.equal(events[0].payload.latest_ad_touch.campaign.gclid, 'automatic-click');
    assert.equal('analytics_consent' in events[0].payload, false);
    assert.equal('ads_consent' in events[0].payload, false);
    assert.equal('consent_observed_at' in events[0].payload, false);
    assert.equal((await db.query('select count(*) as count from bot_journey_funnel')).rows[0].count, 1);
    await db.query('truncate bot_journey_events, bot_journey_accounts, bot_journey_visitors cascade');
  }
});

test('resolver HTTP failures retain their status in bot_journey_failed logs', async t => {
  const unavailable = new BotJourney({ ...journey.config, fetch: async () => new Response(null, { status: 530 }) });
  const visitor = randomUUID(), touch = makeTouch(new URL(journey.config.publicUrl), null);
  const resolve = () => unavailable.resolve(visitor, touch);
  await assert.rejects(resolve, { name: 'Error', status: 530 });
  const log = t.mock.method(console, 'error', () => {});
  await unavailable.safely(resolve);
  assert.equal(log.mock.callCount(), 1);
  assert.deepEqual(JSON.parse(log.mock.calls[0]!.arguments[0]), {
    type: 'bot_journey_failed', error: 'Attribution resolver unavailable (530)', status: 530,
  });
});

test('foreign origins and fabricated identity cannot create a visitor', async () => {
  const foreign = request(null); foreign.headers.set('origin', 'https://evil.example');
  assert.equal((await journey.capture(foreign, null)).status, 403);
  const cross = request(null); cross.headers.set('sec-fetch-site', 'cross-site');
  assert.equal((await journey.capture(cross, null)).status, 403);
  assert.equal((await journey.capture(request(null, undefined, { user_id: 'staff' }), null)).status, 400);
  assert.equal((await db.query('select count(*) as count from bot_journey_visitors')).rows[0].count, 0);
});

test('exports do not call sales or require legacy permission values, and retain historical withdrawals', async () => {
  const visitor = randomUUID();
  await journey.capture(request(visitor), null);
  await journey.signedIn('one', visitor, true);
  await journey.milestone('one', 'bot_created');
  await db.query("update bot_journey_accounts set analytics_consent = 'denied', ads_consent = 'unknown'");
  await db.query("update bot_journey_visitors set analytics_consent = 'unknown', ads_consent = 'denied'");
  await db.query("update bot_journey_events set payload = payload || '{\"analytics_consent\":\"granted\",\"ads_consent\":\"granted\",\"consent_observed_at\":\"old\"}'::jsonb");
  await db.query("update bot_journey_events set withdrawn_at = now() where name = 'bot_account_created'");
  offline = true;
  const response = await journey.export(exportRequest({ action: 'list' }));
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.schema_version, 2);
  assert.equal(result.events.length, 1);
  assert.equal(result.events[0].name, 'bot_created');
  assert.equal('analytics_consent' in result.events[0].payload, false);
  assert.equal('ads_consent' in result.events[0].payload, false);
  assert.equal('consent_observed_at' in result.events[0].payload, false);
  assert.equal(result.events[0].payload.schema_version, 2);
});

test('a delayed resolver keeps capture pending and later fills pre-signup acquisition without inventing direct', async () => {
  const visitor = randomUUID(); offline = true;
  await journey.capture(request(visitor, 'https://bots.camelai.com/new?gclid=original'), null);
  await journey.signedIn('one', visitor, true);
  const pending = (await db.query("select payload from bot_journey_events where name = 'bot_account_created'")).rows[0];
  let events = [pending];
  assert.equal((await journey.export(exportRequest({ action: 'list' }))).status, 200);
  assert.equal(events[0].payload.first_touch, null);
  assert.equal(events[0].payload.capture_quality, 'pending');
  offline = false;
  await journey.retryPending();
  events = await exported();
  assert.equal(events[0].payload.first_touch.campaign.gclid, 'original');
});

test('organic returns retain the latest ad click and pending export pages do not starve newer events', async () => {
  const visitor = randomUUID();
  await journey.capture(request(visitor, 'https://bots.camelai.com/?gclid=retained-click'), null);
  await journey.capture(request(visitor, 'https://bots.camelai.com/', { referrer: 'https://google.com/' }), null);
  await journey.signedIn('one', visitor, true); await journey.milestone('one', 'bot_created');
  const first = await (await journey.export(exportRequest({ action: 'list', limit: 1 }))).json();
  assert.equal(first.events[0].payload.latest_touch.medium, 'organic');
  assert.equal(first.events[0].payload.latest_ad_touch.campaign.gclid, 'retained-click');
  const second = await (await journey.export(exportRequest({ action: 'list', limit: 1, after: first.next_after }))).json();
  assert.notEqual(second.events[0].event_id, first.events[0].event_id);
});

test('an existing user can convert after rollout without a fabricated new signup or original first touch', async () => {
  const visitor = randomUUID(); await journey.capture(request(visitor, 'https://bots.camelai.com/?gclid=returning-click'), null);
  await journey.signedIn('one', visitor, false);
  await journey.milestone('one', 'bot_created');
  const events = await exported();
  assert.equal(events.length, 1); assert.equal(events[0].name, 'bot_created');
  assert.equal(events[0].payload.first_touch, null);
  assert.equal(events[0].payload.capture_quality, 'unavailable');
  assert.equal(events[0].payload.latest_ad_touch.campaign.gclid, 'returning-click');
  const report = (await db.query('select * from bot_journey_funnel')).rows[0];
  assert.equal(report.first_source, 'unknown'); assert.notEqual(report.bot_created_at, null);
});

test('another person\'s anonymous advertising visit cannot rewrite the signed-out account\'s conversion context', async () => {
  const visitor = randomUUID(); await journey.capture(request(visitor, 'https://bots.camelai.com/?gclid=original-person'), null);
  await journey.signedIn('one', visitor, true);
  await journey.capture(request(visitor, 'https://bots.camelai.com/?gclid=another-person'), null);
  await journey.milestone('one', 'bot_created');
  assert.equal((await exported()).find((event: { name: string }) => event.name === 'bot_created').payload.latest_ad_touch.campaign.gclid, 'original-person');
});

test('a second account on a shared browser does not inherit the earlier person\'s first touch; staff never export', async () => {
  const visitor = randomUUID();
  await journey.capture(request(visitor, 'https://bots.camelai.com/?gclid=first-person'), null);
  await journey.signedIn('one', visitor, true);
  await journey.signedIn('two', visitor, true);
  const second = (await db.query("select first_touch, signup_touch from bot_journey_accounts where user_id = 'two'")).rows[0];
  assert.equal(second.first_touch, null); assert.equal(second.signup_touch, null);
  const secondEvent = (await db.query("select payload from bot_journey_events where user_id = 'two'")).rows[0].payload;
  assert.equal(secondEvent.latest_touch, null); assert.equal(secondEvent.latest_ad_touch, null);
  const staff = randomUUID(); await journey.capture(request(staff), null); await journey.signedIn('staff', staff, true);
  await journey.milestone('staff', 'bot_created');
  assert.equal((await exported()).some((e: { payload: { account_ref: string } }) => e.payload.account_ref === staff), false);
  assert.equal((await db.query("select count(*) as count from bot_journey_events where user_id = 'staff'")).rows[0].count, 0);
});

test('signed exports reject altered bodies, wrong keys, stale timestamps and oversized streaming input', async () => {
  const body = JSON.stringify({ action: 'list' });
  const headers = signedHeaders(secret, body);
  assert.equal(signatureValid(secret, body + ' ', new Headers(headers)), false);
  assert.equal(signatureValid(secret, body, new Headers(signedHeaders(secret, body, Date.now() - 600_000))), false);
  const wrong = `whsec_${Buffer.from('another-public-key-for-tests-only').toString('base64')}`;
  assert.equal((await journey.export(exportRequest({ action: 'list' }, wrong))).status, 401);
  await assert.rejects(journey.export(exportRequest({ action: 'list', padding: 'x'.repeat(20_000) })), /body_too_large/);
  assert.equal((await journey.export(exportRequest({ action: 'list', limit: 1000 }))).status, 400);
});

test('paths, referrers, campaign fields and cookie identity are normalized without leaking prompts or identifiers', () => {
  assert.equal(botPath('/bots/secret-name/settings'), '/bots/:bot_id');
  assert.equal(botPath('/auth/discord/callback'), '/*');
  assert.deepEqual(campaign(new URL('https://bots.camelai.com/new?prompt=private&code=token&gclid=ok&utm_source=user@example.com')), { gclid: 'ok' });
  assert.equal(cookieValue('camel_attribution_id=one; camel_attribution_id=two', 'camel_attribution_id'), null);
  assert.equal(makeTouch(new URL('https://bots.camelai.com/new'), 'https://camelai.com/').referrer_host, null);
});

test('capture links a pre-existing signed-in session without inventing a signup', async () => {
  await db.query("update users set created_at = now() - interval '1 day' where id = 'one'");
  const response = await journey.capture(request(null, 'https://bots.camelai.com/new?gclid=session-recovery-click'), 'one');
  assert.equal(response.status, 200);
  const visitor = response.headers.get('set-cookie')!.match(/camel_attribution_id=([^;]+)/)![1]!;
  const account = (await db.query(`select a.*, u.created_at as original_signup_at from bot_journey_accounts a
    join users u on u.id = a.user_id where a.user_id = 'one'`)).rows[0];
  assert.equal(account.active_visitor_id, visitor);
  assert.equal(account.visitor_id, null);
  assert.equal(account.acquisition_known, false);
  assert.equal(account.first_touch, null);
  assert.equal(account.signup_at.toISOString(), account.original_signup_at.toISOString());
  assert.equal((await exported()).length, 0);
  await journey.milestone('one', 'bot_created');
  await journey.milestone('one', 'bot_created');
  await journey.milestone('one', 'bot_added_to_server');
  const events = await exported();
  assert.deepEqual(events.map((event: { name: string }) => event.name), ['bot_created', 'bot_added_to_server']);
  assert.equal(events[0].payload.schema_version, 2);
  assert.equal(events[0].payload.latest_ad_touch.campaign.gclid, 'session-recovery-click');
  assert.equal('ads_consent' in events[0].payload, false);
  assert.equal('analytics_consent' in events[0].payload, false);
  await journey.capture(request(visitor), 'one');
  await journey.milestone('one', 'bot_created');
  assert.equal((await exported()).length, 2);
  const after = (await db.query("select account_ref, first_touch, acquisition_known from bot_journey_accounts where user_id = 'one'")).rows[0];
  assert.equal(after.account_ref, account.account_ref);
  assert.equal(after.first_touch, null);
  assert.equal(after.acquisition_known, false);
});
