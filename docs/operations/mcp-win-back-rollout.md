# MCP win-back review and rollout proposal

Status: proposed, not approved. No customer sends or production settings were changed.
Review date: 2026-10-22. Miguel must approve the final words and rollout scope before enabling.

## Decision

Worth testing for people who requested a bot at MCP consent and never picked it up.
It does not recover everyone who connected ChatGPT or Codex and never asked for a bot.
Keep MCP_WIN_BACK off until the approval and preflight below are complete.

## Proposed words

Subject: Your first bot, {name}, has a draft

camel-builder created a draft of {name} from the description you entered when you connected camelBots.
Open it to try it and see what it does. When you're happy with it, publish it and add it to your Discord server.
You can also return to the app you connected and ask camelBots to make changes.

Primary button: Open {name}
Destination: /bots/{bot}

DM secondary button: Stop these (fu:s:w:{bot}).
Email footer: You're receiving this because you requested a bot when you connected camelBots.
Stop these tips: {signed stop link}

Use the same body in Discord, plain email and HTML. Keep the existing escaping and mention suppression.
These words are a proposal; winBackNotice still has the existing wording. Do not mark them approved merely by merging this document.

Why: saved_snapshot proves saved code, not a successful check, completed build, successful preview or publishable bot.
"Has a draft" is accurate. One primary action reduces the current list of competing instructions.
The requested description explains why camelBots acted before the person returned to their client.

## What the code actually does

Sources: src/ops/first-user-notices.ts (dueWinBacks, deliverWinBacks, send, plan),
src/api/mcp.ts (startFirstBuild, claimFirstBuild), src/ops/owner-notices.ts, src/api/first-users.ts.

- One consent-page build row per account ever. The due query requires an owned bot that still exists,
  request_id present, saved_snapshot present, claimed_at null.
- Starts qualifying 30 minutes after build start, not completion. Ends strictly before 72 hours after start.
  Owner-notices rounds are approximately every two minutes, so 30 minutes is a minimum, not an exact delivery time.
- No builder_send event more than one minute after start. That grace excludes the automatic initial request,
  but can also miss an actual user message in that first minute. Test this before rollout; distinguish automatic
  and human requests if necessary rather than relying on elapsed time.
- Claimed means the first tool call claimed the build. It does not mean merely opening the connected client.
  Opening the website alone also does not suppress this query.
- The query does not require a currently valid MCP grant, an unpublished/unpaused bot, a passed check, or a completed turn.
  Review revoked connections and paused bots as explicit suppression decisions before launch.
- Any win_back ledger row prevents another attempt for that bot. Account uniqueness relies on mcp_first_builds,
  not an independent account-wide uniqueness constraint in first_user_notices.
- No quiet-hour adjustment for win_back. The common one-tip-per-24-hours cap applies, including the hello DM.
  A capped win-back waits only while it remains inside 72 hours.
- Discord first. Email only after a definite unreachable error (50007 or 50278), with an effective verified email
  and configured mailer. An ambiguous DM failure gets no email and no retry, to avoid duplicates.
- A claimed pending row left by a crash can suppress delivery. Sent means the provider accepted the request,
  not that a human received or read it.
- Eligibility is read before delivery. There is no final transactional activity/opt-out recheck in send;
  the users.tips_at update does not recheck notify_tips. Add a final suppression check before launch and test
  returning/opted-out users between selection and send. A tiny external-send race still needs an explicit policy.

## Stop behavior

notify_tips controls all first-user tips, including this one; notify_offline is separate.
DM Stop these sets notify_tips false, including a previously answered card.
Account menu: Tips for getting my bots used (PATCH /api/me notifyTips).
Email uses a signed /auth/tips/stop?t=... URL without login.
GET asks for confirmation and changes nothing; POST stops tips.
List-Unsubscribe and List-Unsubscribe-Post support the mail client's one-click POST.
Do not describe Stop these as stopping only win-backs: it stops the other tips too.
Verify GET, ordinary POST, one-click POST, forged tokens, repeated clicks and subsequent suppression on a test account.
Existing first-user-notices tests cover several of these paths; this review did not execute them.

## Latest funnel evidence and reach estimate

Read-only camelBots ops users snapshot retrieved around 18:06 UTC on October 22.
Windows below end at the newest signup in that snapshot, 2026-10-22 17:49:19.832 UTC.
Team/operator accounts excluded. These are snapshot counts, not matured conversion rates.

| Rolling signup window | Signups | No bot and zero lifetime builder messages | MCP-sourced signups | MCP-sourced with no bot and zero messages |
| --- | ---: | ---: | ---: | ---: |
| 24 hours | 108 | 30 | 48 | 20 |
| 72 hours | 323 | 83 | 151 | 52 |
| 7 days | 722 | 179 | 356 | 114 |

MCP-sourced means source chatgpt, codex or mcp. This is a different window and definition from the supplied
digest's 37 of 115; do not call the difference an improvement.
Of 151 MCP-sourced accounts in 72 hours, 96 have a bot and 26 have a bot but no currently live bot.
96 is a broad screening pool for recent MCP signups, not a qualifying count; 26 is not the eligibility rule.
The exact feature uses build-start time, so neither is a global upper bound for all builds due now.
No MCP account with a bot in this window had zero lifetime builder messages; automatic consent builds can
themselves record a builder send, so zero lifetime messages is not a usable eligibility filter.

The connector currently exposes neither notices nor after_signin nor the first-build/notice ledger.
It cannot verify saved_snapshot, claimed_at, request_id, post-start message timing, opt-out, cap or delivery results.
Exact due recipients and historical send counts remain unknown. Do not report zero qualified or zero previously sent.
Latest findings independently include unused MCP connections, unfinished connections and consent-page abandonment.
Those are separate failure modes. This reminder helps only when a requested draft actually exists.

## Preflight and safe pilot

1. An operator runs scripts/ops.ts notices --json and scripts/ops.ts after_signin --help
   to confirm the available funnel command's syntax. The notices command is read-only and lists win_back with the flag off.
   Filter to due <= now, kind win_back, tips enabled; do not count next-day candidates as due now.
   Separately account for the day cap, delivery reachability and existing pending/failed ledger rows.
   Record the exact denominator and counts by exclusion reason. Inspect kind='win_back' in first_user_notices
   for prior sends/failures/pending claims, and win_back_sent events. Do not send a manual catch-up batch.
2. Verify effective settings on every running production task, without printing secrets:
   MCP_WIN_BACK, OWNER_TIPS, OWNER_NOTICES. Source defaults are not production evidence.
   Verify mail configuration, signed stop links and the actual deployed image.
3. Implement and locally test the copy above, final suppression checks and a win-back-specific owner allowlist,
   send ceiling and stable owner-level randomized holdout. None of these pilot controls exists in the reviewed flag.
   Do not assume MCP_WIN_BACK_OWNERS already works. Keep assignment independent of the first-users hello experiment.
4. Preview Discord and email on controlled accounts, including a name with Markdown/HTML characters.
   Exercise an unclaimed consent build, saved draft, claimed build, later builder message,
   30-minute/72-hour boundaries, opt-out, shared cap, unreachable DM/email fallback and timeout/no fallback.
   Add the win-back to scripts/email-preview.ts (the reviewed file renders the other tips only).
   Run npm run typecheck and the relevant Postgres-backed first-user-notices/MCP tests.
   A preview must not contact customers.
5. Miguel approves the exact DM, email subject/body/footer, audience, timing and pilot cap in the PR.
   Approval of wording is not approval to send to all inactive accounts.
6. Team accounts first with the new allowlist, then an approved small customer pilot
   (proposed maximum 10 sent accounts/day; stable 50% holdout). Review after 24 hours for operational errors.
   Evaluate activation only after the outcome windows mature.
7. Expand only after reviewing deliveries, failures, opt-outs and activation by arm. Keep the 72-hour expiry;
   no older-signup backfill.

## Measurement

Persist each eligible owner's assignment, eligibility time, bot, source and relevant suppression facts.
Measure intention-to-treat from eligibility time in both arms, not send time versus an unmatched signup cohort.
Do not enroll holdout owners repeatedly or send them a delayed catch-up message.
Provider-sent counts and per-channel results come from first_user_notices; win_back_sent is supplemental,
since its opsEvent write is asynchronous and ops events have limited retention.

Primary: owner-initiated builder message or MCP tool use within 24 hours of eligibility.
Exclude the automatic build request. Report counts and rate per arm with the full denominator.
Secondary: successful preview/test, first publish/channel placement, and meaningful successful bot use within 7 days.
Do not count a generated draft or merely hearing a Discord event as activation.
Guardrails: duplicate deliveries (target zero), sends after known opt-out/return/revocation, failure and unreachable
rates, opt-outs and complaints. Stop on duplicates or suppression violations; investigate provider failures.
Report delivered-recipient conversion separately as descriptive, not the causal effect.
Do not optimize on email opens. At small samples, show raw counts and uncertainty rather than declaring a winner.

## Enabling and rollback: operator only

No production configuration was verified or changed in this review.
Current effective sending requires MCP_WIN_BACK=on, OWNER_TIPS not off, and OWNER_NOTICES not off.
After approval, tested pilot controls and preflight:

1. PR the setting in app_env's default in infra/terraform/variables.tf, not an app_env map in prod.tfvars.
   Include the newly implemented pilot controls; leave customer audience empty until approved.
   Merging deploys code, but does not itself apply Terraform settings.
2. Human operator applies through infra/apply.sh, following its guarded plan and confirmation:
   CONFIRM=apply ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' infra/apply.sh
3. Human runs infra/ecs-deploy.sh <current image tag>. Require passing smoke and verify settings on the resulting tasks.
4. Watch notices/ledger/logs across several two-minute rounds and confirm the cap and holdout before expansion.

Rollback win-backs alone by removing MCP_WIN_BACK=on or setting it off through the same PR/apply/roll.
OWNER_TIPS=off disables all tips; OWNER_NOTICES=off disables problem notices too, so neither is the narrow rollback.
A rollback cannot retract a DM/email or guarantee cancellation of a send already in flight.
Do not delete ledger rows to retry: uncertain sends may already have arrived.

References: owner-notices.md, staged-rollouts.md, observability.md, ../../README.md,
../../src/ops/first-user-notices.ts, ../../src/ops/after-signin.ts, ../../src/api/mcp.ts.
