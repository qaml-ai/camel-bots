# camelBot conversion tracking: handoff to the Google-connected project

Updated 19 October 2026 for automatic bot measurement (export schema 2). This is the connection task to give the project with Google access. The implementation does not call Google, create conversion actions, change advertising settings, or deploy itself.

## Task for the Google-connected project

Connect the confirmed camelBot milestones below to Google Ads. Read this document and the implementation in `qaml-ai/camel-bots` together with the sales-site changes in `qaml-ai/camelai-salessite`. Preserve the first-party attribution model and stable event IDs. Use the authenticated outbox rather than inferring success from page URLs or button clicks.

The preferred connection is a server-side import into Google Ads through the Data Manager API. This keeps a persisted backend milestone as the source and uses captured Google click identifiers directly. GA4 can separately receive a reporting copy, but do not make that copy a second biddable conversion for the same milestone.

Do not assume an existing Google sign-in includes Google Ads or Data Manager permissions. Inspect the actual advertiser account, conversion owner, enabled APIs and authorized scopes first. Keep Google credentials in this connected project, not in browser code or these repositories.

## What is implemented

| Event | Meaning | Storage / Ads role |
| --- | --- | --- |
| `bot_handoff_clicked` | A sales-site link to the builder was clicked; carries a random handoff ID | Sales journey store; funnel only |
| `bot_builder_arrived` | The builder's first-party capture succeeded; carries the handoff ID when present | Bots database; funnel only |
| `bot_account_created` | Discord sign-in created an account | Bots outbox; optional secondary conversion |
| `bot_created` | A usable bot was successfully published; the bot has a persisted release | Bots outbox; secondary conversion |
| `bot_added_to_server` | Successful channel/server binding after permission and app-presence checks; a release and binding must exist | Bots outbox; primary conversion |

Each account has at most one creation, publication and installation conversion. Publishing another version, adding another channel, reloading and retrying do not create another acquisition conversion. Installation cancellations and failures do not count. The primary event represents a working server placement, which can occur after Discord's authorization callback when a channel still needs to be selected.

Existing accounts can generate future publication and installation milestones, but are not reported as new signups. Their original acquisition remains unavailable unless it was captured at signup. Nothing backfills pre-rollout milestones.

## Attribution contract

The shared `camel_attribution_id` cookie is a random UUID, HttpOnly, Secure on HTTPS, `Domain=camelai.com`, and valid for 90 days. Browser-supplied account IDs and visitor IDs in URLs are not accepted as identity. Same-site bot links retain prompts/ideas and the handoff ID without replaying original campaign parameters as a new campaign.

The sales site's signed resolver is the canonical touch history. A separate bot-only key can submit builder touches; it cannot submit Run touches or authenticate Run milestone endpoints. Bots persists unresolved original touches and retries them every minute, with at most 20 visitors per pass. A failure stays `pending`, not fabricated `direct`.

For an account acquired while tracking was enabled, `first_touch` and `signup_touch` are frozen at signup. Late evidence can fill a missing snapshot only when it predates that signup. A later login or campaign cannot overwrite original acquisition. Shared-browser second accounts do not inherit the first account's signup history.

`latest_ad_touch` on an event is the most recent known Google ad touch in that account's authenticated conversion context. It is separate from the latest referral, so an organic return does not erase a paid click. The event snapshots its context; later anonymous activity in the same browser does not rewrite that event. First touch is for camelAI's acquisition reporting; Google decides advertising credit under its own rules.

No prompts, bot code, bot/server names, Discord user IDs, emails, IP addresses or authentication codes are included in conversion exports. Paths containing resource identifiers become templates. Google client/session IDs are optional observed values, not generated substitutes.

## First-party rollout, before connecting Google

Production changes still go through the operator. A merge to bots `main` deploys automatically. Migration `101` is already on main. Migration `102_bot_journey_automatic.sql` adds compatibility defaults and removes the funnel permission filter. Number `102` was free on origin/main when this change was prepared; recheck before merge.

1. Deploy the sales change first. It extends the existing signed `/api/marketing-attribution/resolve` route to normalized bot routes and exposes the latest Google ad touch independently from referrals.
2. In the sales site's secret configuration, add `JOURNEY_BOT_WEBHOOK_SECRET`. Use a new `whsec_` plus base64-encoded random key of at least 32 bytes. Store it directly through the normal secret-management workflow. Do not print or paste it into logs, documents or chat. Do not reuse the Run signing key.
3. Apply migrations through the normal release. The journey tables are `bot_journey_visitors`, `bot_journey_accounts`, `bot_journey_events`; it also extends OAuth state. `bot_journey_funnel` is a reporting view.
4. Configure bots:

| Variable | Value / purpose |
| --- | --- |
| `BOT_JOURNEY_ENABLED` | `true` to enable; absent/false leaves tracking off |
| `BOT_JOURNEY_SALES_URL` | `https://camelai.com` by default |
| `BOT_JOURNEY_SALES_SECRET` | The new sales `JOURNEY_BOT_WEBHOOK_SECRET` |
| `BOT_JOURNEY_EXPORT_SECRET` | A different `whsec_` secret, shared only with the Google-connected consumer |
| `BOT_JOURNEY_INTERNAL_USERS` | Additional comma-separated internal Discord user IDs; the existing ops team is excluded automatically |
| `VITE_GA4_MEASUREMENT_ID` | Optional build setting for reading IDs from an existing Google tag; it does not install a tag |

For a staging builder, configure its hostname explicitly in sales `JOURNEY_BOT_HOSTS` (comma-separated; production default `bots.camelai.com`). The sales URL must use HTTPS on a camelAI subdomain, or localhost for development. Keep staging credentials and conversion destinations separate.

The Terraform setting is `bot_journey_enabled` (default false). It supplies the flag, sales URL and both Secrets Manager references to both ECS services, and grants the task execution role access. The secrets must already exist at `camel-bots/BOT_JOURNEY_SALES_SECRET` and `camel-bots/BOT_JOURNEY_EXPORT_SECRET`; Terraform reads metadata only. The apply guard requires an `AWSCURRENT` value for each.

After this configuration is merged, the operator enables it with:

```sh
CONFIRM=apply ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' infra/apply.sh bot_journey_enabled=true
infra/ecs-deploy.sh <current-image-tag>
```

The settings apply registers revisions; the deploy rolls both services and waits for the production smoke. Check `/journey/config` for `{"enabled":true}` afterward. Roll back with `bot_journey_enabled=false` through the same apply and roll.

5. Verify the complete sales → builder → Discord sign-in → publish → server-placement journey before enabling campaign optimization. Do not manufacture a real Google click ID or use a synthetic one to assert attribution success.

## Automatic collection and export

The builder has no consent popup, privacy-choice link, accept/decline cookies, or browser permission listener. When `BOT_JOURNEY_ENABLED=true`, it captures visits, observed Google IDs, and confirmed account milestones automatically. Old `camel_consent` and `camel_ads_consent` cookies and browser GPC do not gate this product's collection or export. It does not change those shared cookies or another product's choices.

The outbox does not check permission fields or call the sales site's `consent_checks` operation. It excludes staff, already acknowledged events, and historically withdrawn events. Previously withdrawn copies are not revived, and the existing once-per-account event keys remain reserved. This release does not backfill milestones that were never recorded.

Migration 102 retains the old database permission columns for nodes running the previous build during a rolling deploy. Their compatibility default is `unknown`, not a user grant. New code neither reads nor writes those choices. Export schema 2 omits the old fields even on previously stored events. The signed sales resolver still supplies attribution history; a resolver outage leaves original attribution pending and does not prevent reading the outbox.

This repository does not install Google's tag or modify its remote settings. It does not enable personalized advertising.

## Matching changes outside this repository

The Google-connected consumer must support export schema 2 and stop requiring `analytics_consent`, `ads_consent`, or `consent_observed_at`. None of those fields is present. Do not replace them with invented grants. Keep real click IDs, stable transaction IDs, deduplication, delivery diagnostics, and staff exclusions.

The sales site's first-party capture and Google settings have their own collection rules. In the sales implementation inspected for this change, unknown visitors are collected only if `JOURNEY_COLLECT_UNKNOWN=true`; legacy refusals and browser privacy signals can still suppress sales-page history. Bots can capture its own arriving campaign parameters, but it cannot recover a sales-page click that the sales site never recorded. Coordinate the sales-side policy separately if the same automatic collection behavior is wanted there.

The public privacy policy checked on 19 October says Google Analytics requires an explicit analytics grant and that cookies are not used for ads. Reconcile that wording with the intended deployment in the sales-site repository. This code change is not a determination that a jurisdiction or Google policy exempts the company.

## Read and acknowledge the outbox

Endpoint: `POST https://bots.camelai.com/journey/conversions`.

Use Standard Webhooks HMAC-SHA256 headers over the exact UTF-8 request body. The request ID is a new random UUID; timestamp is Unix seconds within five minutes. The key is the decoded base64 suffix after `whsec_`.

```js
import { createHmac, randomUUID } from 'node:crypto';

async function botOutbox(value) {
  const secret = process.env.BOT_JOURNEY_EXPORT_SECRET;
  if (!secret?.startsWith('whsec_')) throw new Error('Missing bot outbox secret');
  const body = JSON.stringify(value);
  const id = randomUUID(), timestamp = String(Math.floor(Date.now() / 1000));
  const signature = createHmac('sha256', Buffer.from(secret.slice(6), 'base64'))
    .update(`${id}.${timestamp}.${body}`).digest('base64');
  const response = await fetch('https://bots.camelai.com/journey/conversions', {
    method: 'POST', body,
    headers: {
      'content-type': 'application/json',
      'webhook-id': id, 'webhook-timestamp': timestamp,
      'webhook-signature': `v1,${signature}`,
    },
  });
  if (!response.ok) throw new Error(`Bot outbox HTTP ${response.status}`);
  return response.json();
}

const batch = await botOutbox({ action: 'list', limit: 100, after: '0' });
// Process privately. Never log full events, click IDs or credentials.
// After confirmed downstream processing only:
// await botOutbox({ action: 'ack', event_ids: successfulEventIds });
```

The response has `schema_version: 2`, `events`, and `next_after`. Each event has a string `sequence`, UUID `event_id`, `name`, ISO timestamp `occurred_at`, and `payload` containing `product: "bots"`, an opaque `account_ref`, `first_touch`, `signup_touch`, `latest_touch`, `latest_ad_touch`, `capture_quality`, and optional observed Google IDs. Payloads also declare `schema_version: 2`; they contain no permission states or permission timestamp. Touches include their own timestamp and `campaign` object with the allowlisted UTMs/click identifiers.

Use `after: next_after` to scan all pending pages; this prevents unmatched organic rows at the front from hiding later paid conversions. Continue until `next_after` is null. Restart each polling sweep from `after: "0"`, so pending attribution and transient delivery failures are revisited. Acknowledgement is idempotent and affects at most 100 event IDs. The outbox intentionally has no public bulk-export or arbitrary-event insertion endpoint.

The consumer must keep its own durable ledger keyed by `(event_id, destination)` with request IDs, retries, diagnostics and terminal failures. `sent_at` is a one-consumer acknowledgement, so use one orchestrating consumer if sending to both Ads and Analytics. Never acknowledge validation-only requests, a failed batch, or a network timeout with an unknown result. Retrying the same conversion must preserve its transaction ID.

## Google Ads connection

Create or reuse three appropriately named conversion actions. Make `bot_added_to_server` primary and select its standard goal for this campaign. Keep `bot_created` and signup secondary for observation. Use count **One** for these acquisition actions; the application additionally enforces once per account. Do not add secondary actions to a custom bidding goal accidentally. Do not assign invented revenue to usage milestones.

For a new server import, use the current Data Manager API. Google's older `UploadClickConversions` route has an access restriction for new upload integrations dating from June 2026; do not assume an old SDK example is usable.

For each eligible milestone, map:

| First-party field | Data Manager event field |
| --- | --- |
| `occurred_at` | `eventTimestamp` |
| `event_id` | `transactionId` (stable on every retry) |
| Confirmed website milestone | `eventSource: "WEB"` |
| Most recent eligible captured click ID | `adIdentifiers.gclid`, `gbraid`, or `wbraid` |
| No ad-user-data choice collected | Leave `consent.adUserData` unspecified; never fabricate `CONSENT_GRANTED` |
| Personalized advertising disabled | Keep `consent.adPersonalization: "CONSENT_DENIED"` |
| Event name | Select the corresponding configured conversion destination |

Google documents these consent fields as optional DMA settings. The connected consumer must apply the destination's actual regional requirements and verify ingestion diagnostics; an absent field is not proof of user consent or Google eligibility.

Inspect `payload.latest_ad_touch` first. For older/unresolved evidence, inspect the other touch snapshots only for genuinely recorded click IDs at or before the event. Never replace a click ID with a visitor UUID, UTM, account reference or fabricated value. A row without an eligible identifier remains an internal funnel event. Respect Google's matching and conversion windows; expired identifiers do not become valid by changing timestamps.

The destination uses the actual advertiser/conversion-owner account and conversion-action ID, verified through the connected Google account. Run a validation-only request first, then an authorized real test. Persist ingestion request IDs and inspect downstream diagnostics; API acceptance alone does not prove ad attribution. Handle failed batches and warnings as documented. Schedule the consumer in the connected project's own environment after validation; nothing in this repository schedules Google uploads.

If retaining GA4 reporting, use one web stream/tag across sales and bots, shared root-domain cookies, real Google IDs and the Google settings applicable to that destination. Do not infer Ads attribution merely by attaching `first_touch_source` as a custom event parameter. Old signup session IDs are not current sessions indefinitely, and delayed Measurement Protocol events have timing/session attribution constraints. Keep GA4 copies outside Ads bidding when the Data Manager import supplies the same conversion.

## First-party reporting

Query `select * from bot_journey_funnel` for one row per non-internal account: first source/medium/campaign, signup time and confirmed milestone times. It distinguishes missing acquisition from direct visits. Clicks remain in sales `journey_events`; arrivals remain in bots `bot_journey_events`, correlated by handoff ID and the shared visitor identity. The advertising export intentionally excludes these browser observations.

## Validation and limits

The implementation has tests using every actual bots migration in an isolated PostgreSQL runtime, actual Discord OAuth state with fake Discord responses, and the real sales D1 handlers in a cross-repository integration test. They cover original attribution, paid/organic returns, pending lookup recovery, automatic collection without permission cookies, legacy values, staff, shared browsers, signed requests and duplicate milestones.

This automatic-collection change has not been deployed, connected to Google, or verified against a real Discord authorization and server placement in production. Existing native-Discord/CLI flows with no attributable browser remain unattributed. Browser blockers, cookie deletion and different devices can break anonymous continuity. Local recording failures log `bot_journey_failed` without changing the product action; this is not a claim of lossless telemetry. Monitor that signal and pending resolver rows. Apply normal data retention and access controls to these first-party tables.

## Official references checked on 19 October 2026

- [Data Manager event schema](https://developers.google.com/data-manager/api/reference/rest/v1/events/ingest)
- [Google Ads event ingestion and diagnostics](https://developers.google.com/data-manager/api/devguides/events/google-ads/offline/send-events)
- [Consent fields](https://developers.google.com/data-manager/api/reference/rest/v1/Consent)
- [Older upload endpoint access restriction](https://developers.google.com/google-ads/api/docs/conversions/upload-offline)
- [Primary and secondary conversion actions](https://support.google.com/google-ads/answer/11461796)
- [Google consent mode](https://developers.google.com/tag-platform/security/guides/consent)
- [GA4 Measurement Protocol timing](https://developers.google.com/analytics/devguides/collection/protocol/ga4/sending-events)
