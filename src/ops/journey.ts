import type { Db } from "../db.ts";
import { scrub } from "./events.ts";

const iso = (value: Date | null) => value?.toISOString() ?? null;

/** Passive counts only. In particular, do not call BotJourney.export: it can withdraw waiting copies. */
export async function journeyHealth(db: Db, team: string[]) {
  const [visitors, accounts, events] = await Promise.all([
    db.query(`select count(*)::int as visitors,
      count(*) filter (where analytics_consent = 'granted' and pending_touch is not null)::int as pending_attribution,
      min(updated_at) filter (where analytics_consent = 'granted' and pending_touch is not null) as oldest_pending_attribution,
      max(updated_at) as last_capture_at from bot_journey_visitors`),
    db.query(`select count(*)::int as accounts,
      count(*) filter (where not acquisition_known)::int as acquisition_unavailable,
      count(*) filter (where acquisition_known and first_touch is null)::int as acquisition_pending
      from bot_journey_accounts where not is_internal and not (user_id = any($1::text[])) and analytics_consent = 'granted'`, [team]),
    db.query(`select e.name, count(*)::int as recorded,
      count(*) filter (where e.sent_at is not null)::int as acknowledged,
      count(*) filter (where e.sent_at is null and e.withdrawn_at is not null)::int as withdrawn,
      count(*) filter (where e.sent_at is null and e.withdrawn_at is null)::int as pending,
      count(*) filter (where e.sent_at is null and e.withdrawn_at is null
        and a.analytics_consent = 'granted' and a.ads_consent = 'granted'
        and v.analytics_consent = 'granted' and v.ads_consent = 'granted'
        and e.payload->>'analytics_consent' = 'granted' and e.payload->>'ads_consent' = 'granted')::int as pending_local_consent,
      min(e.occurred_at) filter (where e.sent_at is null and e.withdrawn_at is null) as oldest_pending_at,
      max(e.occurred_at) as last_event_at
      from bot_journey_events e join bot_journey_accounts a using (user_id)
      left join bot_journey_visitors v on v.visitor_id = e.visitor_id
      where not a.is_internal and not (a.user_id = any($1::text[])) and e.name <> 'bot_builder_arrived'
      group by e.name order by e.name`, [team]),
  ]);
  return {
    rows: events.rows.map(row => ({ ...row, oldest_pending_at: iso(row.oldest_pending_at), last_event_at: iso(row.last_event_at) })),
    summary: { ...visitors.rows[0], ...accounts.rows[0],
      oldest_pending_attribution: iso(visitors.rows[0].oldest_pending_attribution), last_capture_at: iso(visitors.rows[0].last_capture_at) },
  };
}

/** Signup cohorts, with milestones reached at any later time. No raw touch, campaign or identity is returned. */
export async function journeyFunnel(db: Db, team: string[], days: number) {
  const { rows } = await db.query(`select to_char(f.signup_at at time zone 'UTC', 'YYYY-MM-DD') as day,
    f.first_source as source, f.first_medium as medium, f.capture_quality,
    count(*)::int as accounts, count(*) filter (where a.acquisition_known)::int as acquired_accounts,
    count(*) filter (where not a.acquisition_known)::int as existing_accounts,
    count(*) filter (where f.bot_created_at is not null)::int as bot_created,
    count(*) filter (where f.bot_added_to_server_at is not null)::int as bot_added_to_server
    from bot_journey_funnel f join bot_journey_accounts a using (account_ref)
    where not (a.user_id = any($1::text[]))
      and f.signup_at >= (date_trunc('day', now() at time zone 'UTC') - make_interval(days => $2 - 1)) at time zone 'UTC'
    group by 1, 2, 3, 4 order by 1 desc, accounts desc, 2, 3, 4 limit 1001`, [team, days]);
  return { rows: rows.slice(0, 1000).map(row => ({ ...row, source: scrub(row.source, 120), medium: scrub(row.medium, 80) })), truncated: rows.length > 1000 };
}

/** Only the attribution fields ops needs; never serialize an entire stored touch or campaign. */
function touchSummary(value: unknown) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const touch = value as Record<string, unknown>;
  const campaign = touch.campaign && typeof touch.campaign === "object" ? touch.campaign as Record<string, unknown> : {};
  const text = (value: unknown) => typeof value === "string" ? scrub(value, 200) : null;
  return {
    captured_at: text(touch.captured_at), source: text(touch.source), medium: text(touch.medium),
    landing_path: text(touch.landing_path), referrer_host: text(touch.referrer_host),
    campaign: Object.fromEntries(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content", "gad_source"].flatMap(key => typeof campaign[key] === "string" ? [[key, text(campaign[key])]] : [])),
    google_click_id_present: ["gclid", "gbraid", "wbraid"].some(key => typeof campaign[key] === "string" && !!campaign[key]),
  };
}

const accountColumns = `a.account_ref, a.user_id, u.name as user_name, a.signup_at, a.acquisition_known,
  case when not a.acquisition_known then 'unavailable' when a.first_touch is null then 'pending' else 'complete' end as capture_quality,
  a.analytics_consent, a.ads_consent, (a.is_internal or a.user_id = any($1::text[])) as internal,
  a.first_touch, a.signup_touch, a.signup_ad_touch, a.conversion_touch, a.conversion_ad_touch`;
const accountRow = (row: Record<string, any>) => ({
  account_ref: row.account_ref, user_id: row.user_id, user_name: scrub(row.user_name, 120), signup_at: iso(row.signup_at),
  acquisition_known: row.acquisition_known, capture_quality: row.capture_quality, internal: row.internal,
  analytics_consent: row.analytics_consent, ads_consent: row.ads_consent,
  first_touch: touchSummary(row.first_touch), signup_touch: touchSummary(row.signup_touch), signup_ad_touch: touchSummary(row.signup_ad_touch),
  conversion_touch: touchSummary(row.conversion_touch), conversion_ad_touch: touchSummary(row.conversion_ad_touch),
});

/** Individual records for finding an account to inspect, including refused consent so it can be diagnosed. */
export async function journeyAccounts(db: Db, team: string[], days: number, limit: number, includeInternal: boolean) {
  const { rows } = await db.query(`select ${accountColumns}, e.bot_created_at, e.bot_added_to_server_at, e.last_event_at,
    e.pending, e.acknowledged, e.withdrawn
    from bot_journey_accounts a join users u on u.id = a.user_id
    left join lateral (select min(occurred_at) filter (where name = 'bot_created') as bot_created_at,
      min(occurred_at) filter (where name = 'bot_added_to_server') as bot_added_to_server_at, max(occurred_at) as last_event_at,
      count(*) filter (where sent_at is null and withdrawn_at is null)::int as pending,
      count(*) filter (where sent_at is not null)::int as acknowledged,
      count(*) filter (where sent_at is null and withdrawn_at is not null)::int as withdrawn
      from bot_journey_events where user_id = a.user_id and name <> 'bot_builder_arrived') e on true
    where ($4 or (not a.is_internal and not (a.user_id = any($1::text[]))))
      and a.signup_at >= (date_trunc('day', now() at time zone 'UTC') - make_interval(days => $2 - 1)) at time zone 'UTC'
    order by a.signup_at desc, a.user_id limit $3`, [team, days, limit + 1, includeInternal]);
  return { rows: rows.slice(0, limit).map(row => ({ ...accountRow(row),
    bot_created_at: iso(row.bot_created_at), bot_added_to_server_at: iso(row.bot_added_to_server_at), last_event_at: iso(row.last_event_at),
    pending: row.pending, acknowledged: row.acknowledged, withdrawn: row.withdrawn })), truncated: rows.length > limit };
}

/** An exact lookup may inspect an internal account too. Identity is explicit; browser identities remain private. */
export async function journeyAccount(db: Db, team: string[], account: string) {
  const { rows: [found] } = await db.query(`select ${accountColumns} from bot_journey_accounts a join users u on u.id = a.user_id
    where a.user_id = $2 or a.account_ref::text = $2`, [team, account]);
  if (!found) return null;
  const { rows } = await db.query(`select sequence::text, event_id, name, occurred_at, sent_at, withdrawn_at,
    payload->>'capture_quality' as capture_quality, payload->>'analytics_consent' as analytics_consent, payload->>'ads_consent' as ads_consent,
    payload->'first_touch' as first_touch, payload->'signup_touch' as signup_touch,
    payload->'latest_touch' as latest_touch, payload->'latest_ad_touch' as latest_ad_touch
    from bot_journey_events where user_id = $1 and name <> 'bot_builder_arrived' order by sequence`, [found.user_id]);
  return { account: accountRow(found), rows: rows.map(row => ({
    sequence: row.sequence, event_id: row.event_id, name: row.name, occurred_at: iso(row.occurred_at),
    acknowledged_at: iso(row.sent_at), withdrawn_at: iso(row.withdrawn_at),
    state: row.sent_at ? "acknowledged" : row.withdrawn_at ? "withdrawn" : "pending",
    capture_quality: row.capture_quality, analytics_consent: row.analytics_consent, ads_consent: row.ads_consent,
    first_touch: touchSummary(row.first_touch), signup_touch: touchSummary(row.signup_touch),
    latest_touch: touchSummary(row.latest_touch), latest_ad_touch: touchSummary(row.latest_ad_touch),
  })) };
}
