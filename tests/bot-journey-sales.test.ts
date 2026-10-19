import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { PGlite } from '@electric-sql/pglite';
import { migrate, type Db } from '../src/db.ts';
import { BotJourney, signedHeaders } from '../src/journey/journey.ts';

test('real sales D1 handlers and bots Postgres preserve a paid journey end to end', { skip: !process.env.CAMEL_SALES_REPO }, async t => {
  const root = resolve(process.env.CAMEL_SALES_REPO!);
  const load = (path: string) => import(pathToFileURL(resolve(root, path)).href);
  const { SqliteJourneyDatabase } = await load('tests/journey-sqlite.ts');
  const { handleSalesJourneyCapture, handleSalesJourneyEvents } = await load('app/lib/journey-sales.server.ts');
  const { handleJourneyAttributionResolve } = await load('app/lib/journey-attribution.server.ts');
  const d1 = new SqliteJourneyDatabase(); t.after(() => d1.close());
  const secret = `whsec_${Buffer.from('public-cross-repo-bot-key-not-production').toString('base64')}`;
  const env = { JOURNEY_ENABLED: 'true', JOURNEY_DB: d1, JOURNEY_WEBHOOK_SECRET: `whsec_${Buffer.from('public-run-key-not-production').toString('base64')}`, JOURNEY_BOT_WEBHOOK_SECRET: secret };
  const page = new Request('https://camelai.com/api/marketing-attribution', { method: 'POST',
    headers: { origin: 'https://camelai.com', cookie: 'camel_consent=granted', 'content-type': 'application/json' },
    body: JSON.stringify({ pageUrl: 'https://camelai.com/?gclid=paid-cross-repo-click&utm_campaign=bots', referrer: 'https://google.com/' }) });
  const captured = await handleSalesJourneyCapture(page, env);
  assert.equal(captured.status, 200);
  const { id: visitor } = await captured.json();
  const handoff = randomUUID();
  const clicked = await handleSalesJourneyEvents(new Request('https://camelai.com/api/journey/events', { method: 'POST',
    headers: { origin: 'https://camelai.com', 'content-type': 'application/json', cookie: `camel_consent=granted; camel_attribution_id=${visitor}` },
    body: JSON.stringify({ schema_version: 1, events: [{ event_id: randomUUID(), name: 'bot_handoff_clicked', occurred_at: new Date().toISOString(),
      page_path: '/', referrer_host: null, properties: { handoff_id: handoff, cta_id: 'bots_hero_build', cta_location: 'hero', destination_path: '/new' } }] }),
  }), env);
  assert.equal(clicked.status, 200);
  const pg = new PGlite(); t.after(() => pg.close());
  const query = async (sql: string, params?: unknown[]) => {
    const result = params ? await pg.query(sql, params) : (await pg.exec(sql)).at(-1)!;
    return { rows: result.rows, rowCount: result.affectedRows };
  };
  const db = { query, connect: async () => ({ query, release() {} }) } as unknown as Db;
  await migrate(db); await db.query("insert into users (id, name) values ('test-person', 'Test Person')");
  const journey = new BotJourney({ db, publicUrl: 'https://bots.camelai.com', salesUrl: 'https://camelai.com', salesSecret: secret, exportSecret: secret,
    internalUsers: [], fetch: (url, options) => handleJourneyAttributionResolve(new Request(url, options), env) });
  const arrived = await journey.capture(new Request('https://bots.camelai.com/journey/capture', { method: 'POST',
    headers: { origin: 'https://bots.camelai.com', 'content-type': 'application/json', cookie: `camel_attribution_id=${visitor}; camel_consent=granted; camel_ads_consent=granted` },
    body: JSON.stringify({ page_url: `https://bots.camelai.com/new?camel_bot_handoff=${handoff}`, referrer: 'https://camelai.com/', arrival_id: randomUUID() }),
  }), null);
  assert.equal(arrived.status, 200);
  await journey.signedIn('test-person', visitor, true);
  await journey.milestone('test-person', 'bot_created');
  await journey.milestone('test-person', 'bot_added_to_server');
  const body = JSON.stringify({ action: 'list' });
  const conversions = await (await journey.export(new Request('https://bots.camelai.com/journey/conversions', {
    method: 'POST', body, headers: signedHeaders(secret, body),
  }))).json();
  assert.equal(conversions.events.length, 3);
  for (const event of conversions.events) {
    assert.equal(event.payload.first_touch.landing_page, 'https://camelai.com/');
    assert.equal(event.payload.latest_ad_touch.campaign.gclid, 'paid-cross-repo-click');
    assert.equal(event.payload.latest_ad_touch.campaign.utm_campaign, 'bots');
  }
  assert.equal((await db.query("select payload->>'handoff_id' as handoff from bot_journey_events where name = 'bot_builder_arrived'")).rows[0].handoff, handoff);
  assert.equal(d1.rows('journey_events').length, 1);
  const { refusalStatements } = await load('app/lib/journey-consent.server.ts');
  const { journeyVisitorHash } = await load('app/lib/journey-store.server.ts');
  await d1.batch(refusalStatements(d1, { visitorHash: await journeyVisitorHash(visitor), deniedAt: Date.now() }, Date.now()));
  const afterRefusal = await (await journey.export(new Request('https://bots.camelai.com/journey/conversions', {
    method: 'POST', body, headers: signedHeaders(secret, body),
  }))).json();
  assert.equal(afterRefusal.events.length, 0);
  assert.equal((await db.query('select count(*) as count from bot_journey_events where user_id is not null and withdrawn_at is not null')).rows[0].count, 3);
});
