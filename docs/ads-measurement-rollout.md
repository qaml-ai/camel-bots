# Advertising measurement rollout

Deploy the paired sales-site change and D1 migration 0008 first, then bots
migration 102. Recheck the migration numbers on main before merge. Both sites
share `camel_ads_consent` on camelai.com. Bots uses the signed sales resolver's
`camel-ads-v1` advertising decision rather than requiring a GA4 analytics grant.
Google IDs are still read only with an analytics grant. No Google tag, client
credential or cookieless Consent Mode is introduced here.

The native advertising dialog asks one question, saves a root-domain choice,
clears a conflicting host-only cookie, and retries authenticated capture. It
uses the browser's modal top layer and explicit pointer events so application
overlays do not leave its buttons behind the app. GPC disables Allow. An
already-eligible visitor is not automatically prompted. Existing analytics
preferences can be changed in the sales website's Cookie settings.

An account missed at sign-in can be linked during a later permitted capture.
This creates no fabricated signup conversion and does not backfill old actions.
Future confirmed milestones use the original backend timestamps and stable IDs.
Legacy queued conversions remain readable after a canonical policy update.

Automatic regions are configured once in sales `JOURNEY_ADS_AUTOMATIC_REGIONS`
and remain empty by default. Only explicit adopted US state entries are
accepted, never a blanket US or a non-US opt-in region. Confirm the applicability
of each rule and the disclosures before enabling it. A regional decision keeps
`preference=unknown`; it is not explicit consent. The bots server cannot infer
location from a Google campaign or a caller-provided country header. It uses
the last trusted sales-side observation. A direct builder visitor without one
needs an explicit advertising grant in v1.

The source export checks current policy and advertising refusal history before
releasing a batch. Event snapshots preserve permission at the event; changing
a preference later cannot rewrite them. Refused pending copies are withdrawn
permanently. Staff and events without a genuine matching Google click remain
excluded. The connected importer must understand this versioned contract before
regional exports are enabled. Explicit grants map to Google grants; regional
unknowns do not. Google processing/attribution must still be validated live.

Production deployment and any infrastructure apply require the normal operator
workflow. Do not merge/apply as part of an agent's review-only work. The importer
is maintained in the Google Ads project; it checks an enabled or paused campaign
at $30/day and must be deployed with credentials and durable storage. Keeping a
terminal open is not a hosted service. No production rollout was performed by
this change.

Validation:

```sh
npm run typecheck
CAMEL_SALES_REPO=/path/to/paired-sales-checkout node --test tests/bot-journey.test.ts tests/bot-journey-sales.test.ts
npm --prefix web run typecheck
npm --prefix web test -- --run src/lib/bot-journey.test.ts
```

The integration suite uses real SQLite sales handlers and all Postgres
migrations in PGlite. It covers explicit and regional eligibility, GA4 grants
absent or refused, original paid attribution, confirmed milestones and refusal.
It uses synthetic click values only inside isolated tests, never Google uploads.
