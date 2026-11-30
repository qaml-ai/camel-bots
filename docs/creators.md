# Creator program

People who post videos about camelBot can apply for a creator account: higher free AI limits while they post
one new video a week. Conversions do not keep anyone in the program. They earn the normal invite credits.
The code is `src/app/creators.ts`, the numbers and DMs `src/shared/creators.ts`.

## How it works

1. **The offer.** Someone with a published bot and at least 3 active days (`user_days`: their first day and two returns)
   sees it. A received bot does not qualify its owner for the creator offer or count as a referred maker’s first published bot.
   On 2026-11-02, 444 people qualified and about 25% of a sign-up week got there, so about 200 more a week.
   This is a soft limit (founder, 2026-11-03): it decides only who is shown the links. `/creators` takes an application
   from anyone signed in, so the team can send a new person who asks straight there, and review decides as for anyone.
2. **Applying.** `/creators` asks for 1 to 3 social profiles (platform and handle or link), a link to one video already posted, a code and an
   agreement to the [video basics](#video-basics), #ad or #sponsored among them. There is no follower minimum. While pending, they can edit or withdraw
   the application. Edits keep its place in the queue and do not send another team email.
3. **Review.** The team approves or declines on `/ops` (Creators tab) or with `scripts/ops.ts creator`. Each application
   emails the team, with the applicant's Discord profile. Nothing is approved by itself: approvals are what bound the
   program's cost. A decision can carry a note, the team's own words, which camelBot's DM quotes after its own.
4. **Limits.** While a creator's limits run, they get 5 times the free AI for camel-builder and their bots: 500 credits
   a month under the monthly free tier (none on a paid plan, whose credits replace it), or 5 times each daily amount,
   first two UTC days included, outside it. `src/shared/free-tier.ts` supplies the multiplier and bases.
5. **Weekly videos.** Approval records the application video and starts 7 days of higher limits. An approved creator
   adds a new video link and it waits for the team, like an application (founder, 2026-11-05: to give feedback each
   week and turn down a video that repeats the last one). Each new video emails the team. Approving it sets the date to
   the later of its current value and 7 days from the approval, so videos do not stack. A DM warns 2 days before the
   date, unless a video is already waiting. See [Weekly videos](#weekly-videos).
6. **After limits end.** The code keeps working. Adding a new video turns limits back on for 7 days once the team
   approves it, with no new application. Only `creator remove` stops a code.
7. **The camelCreator role.** While limits run, the creator has the camelCreator role in the camelAI Discord. It goes when
   they end: losing it is meant to be felt (founder, 2026-11-05). See [Discord role](#discord-role).

## Video basics

The founder found (2026-11-09) that creators' videos rarely tagged us or said what camelBot is, and many were still
pictures under a filter with no story. So every video now has four basics (founder, 2026-11-09):

1. Say camelBot is a Discord bot builder, out loud or on screen, in the language they post in.
2. Tag @usecamelAI in the caption (our name on TikTok, YouTube, Instagram and X).
3. #ad or #sponsored, at the start of the caption so it isn't hidden behind "more".
4. Once approved, their code in the caption (the `/r/CODE` link). The application video is posted before applying,
   when no code works yet, so it doesn't need one.

The creator page lists them, with a Copy caption button that covers 2 to 4 (`#ad Made with camelBot, the Discord bot
builder by @usecamelAI 🐫` plus the code and link once approved). Applying means agreeing to the first three: the form's
checkbox, recorded as `disclosure_agreed_at`. The approved DM repeats all four. The team checks them on every review
(the Creators tab says what to check) and can decline an application or not count a weekly video with
`missing_basics`: "It's missing some of the basics every video needs. Your creator page lists them."

Under the basics the page gives tips, not rules: a short story in four beats (open with the best moment, show how you
made it, show it working, end with your code or link), explaining as you go, and no slideshows of screenshots, with an
example script and video ideas one tap away. Approved creators see the basics compactly beside Add video and the tips
folded, since they come back each week. The free credits card stays one line.

## Weekly videos

A weekly video is waiting (`creator_videos.approved_at` and `rejected_at` both null), approved or not counted.

- **One waits at a time.** A second while one waits is refused (`video_waiting`): extra videos never added days, and
  each one is the team's time. The creator page says to add the next once we've watched it.
- **The hold.** A video added before the date keeps limits and the role on past the date until the team decides, so
  someone on time never loses either because we were slow. No ending or ended DM goes while it waits. A video added
  after the date holds nothing: limits come back when it's approved. The hold has no time limit: a review left for a
  week costs at most a week of creator limits.
- **Approve.** The date becomes the later of its current value and 7 days from now. camelBot DMs the new date.
- **Don't count.** Works on a waiting video, and on an approved one found wrong later. Not counting a waiting video
  never moves the date (so a team extension stays). Not counting an approved one moves the date back to the earlier of
  its current value and the newest remaining approved video's approval plus 7 days (now if none remain). It never
  extends the date. The DM says the next date to add one by, or that limits ended. Rejected links stay recorded and
  cannot be used again by anyone. If the video added a profile, Don't count frees it while the video waits, or later
  with reason `not_yours`. Any other reason on an already-approved video keeps the profile.

"One rule for limits on" is `creatorLimitsOnSql` in `src/app/creator-sql.ts`: approved, and the date is ahead or a
video added before it waits. Allowances, the role, the minute check, `/api/creators/me` and the report all use it.
Videos added before 2026-11-05's change counted when added; the migration marks them approved at that time.

Video keys ignore the scheme, a leading `www.` or `m.`, trailing path slashes, fragments and tracking queries.
YouTube watch links keep only `v`; `youtu.be` and YouTube shorts links use the same key as the watch link.
Applications also refuse video keys already recorded in `creator_videos`.

A **maker** is a new account whose referral (`referrals`, not void, claimed at or after the creator's `applied_at`) names
this creator and who owns a bot with a published version. Their Discord account must be at least 7 days old when they
claimed: snowflake time, as `oldEnough` in rewards.ts. Too new is recorded once with `counted = false` and never counts.
Both a creator's code and their old invite link count: everything reads `referrals.referrer`. Makers feed stats only;
they do not change the date or send a creator-program DM.

## Profiles

An applicant claims 1 to 3 profiles. Each profile belongs to one person, across pending, approved and declined
applications. Handles compare without case; links are cleaned and known hosts select the platform. Duplicate rows
count once. Pending edits replace the claims. Withdrawal and removal free them; declining keeps them for a re-apply.
The three-profile limit keeps claims focused on the accounts used for the program; pick up to three to continue.
After approval, a creator can add a profile with a weekly video from it. They confirm the detected account before
anything is saved. It is held while the video waits. Approving keeps it. Don't count frees it while waiting, or later
with `not_yours`. There is no profile cap after approval: each added profile comes with a video the team reviews, and
only one video waits at a time. Applications still take 1 to 3.
Claims live in `creator_profiles`; `creators.social_url` keeps the first profile link for old readers. Older clients
can still apply with `socialUrl` alone.

The application video must match a claimed profile when its owner is known. A weekly video can also add its profile.
We first read the handle from the link (`link`). Otherwise YouTube and TikTok links use the platform's public oEmbed endpoint
(`lookup`), with a 4-second timeout before opening a transaction. Only a YouTube author URL with an `@handle` or
TikTok's `author_unique_id` counts. Failed lookups, channel IDs and links that do not name an account are accepted
as `unchecked` and shown to the team. If any claim on the video's platform is a YouTube `channel/`, `c/` or `user/`
alias, a known author is also `unchecked`: aliases cannot be compared with handles. Otherwise a known author must
match a claimed handle on that platform, or the creator must confirm adding that profile with the weekly video.
A profile claimed by someone else answers `profile_taken`. This compares handles; it does not prove control of a
profile. Remove an impostor to free their claims. The author handle and check are kept with the application and each video.

## Discord role

The camelCreator role in the camelAI Discord (`CREATOR_ROLE` in `src/shared/creators.ts`) follows the limits exactly:

- **On** when someone is approved, has a video approved or is extended, at once, through the shared camel app.
- **Off** when their date passes (and no video added before it waits), within a minute, or when they are removed or a
  video not counted pulls the date back or ends a hold, at once.
- Someone whose limits run but who isn't in the server is marked `not_in_server`. Each 15-minute round looks again, so
  the role arrives within 15 minutes of joining. The round also gives it back to anyone who lost it (left and rejoined,
  or had it taken by hand).

camelBot finds the role by name ("camelCreator", case aside) and keeps its id for 10 minutes. Nothing happens until it
exists. Setup, in Discord:

1. Make a role named camelCreator. Put it below camelBot's role (Discord lets an app give only roles under its own) and make
   sure camelBot has Manage Roles.
2. Make a forum channel for creators' videos. For @everyone: View Channel and Send Messages in Posts on, Create Posts
   off. For camelCreator: Create Posts on. Discord enforces this itself; no bot moderates the channel.

`creators.discord_role` keeps what camelBot last did: null (not given by us), `on`, or `not_in_server`. A role the team
gives by hand to someone who isn't a creator is left alone. The role's changes are logged as `creator_role`; failures
(missing permissions, the role placed above camelBot's) as `creator_role_failed` and `creator_role_missing`, and are
tried again: removals every minute, the rest every round.

## Codes

A creator picks a code: 3 to 20 letters and digits, upper-cased, not reserved (`RESERVED_CREATOR_CODES`), not in use by
anyone in `creators.code`, `referral_codes.code` or `reward_codes.code`. It works only while `status = 'approved'`. It
reaches a viewer two ways, because small creators often have no clickable link: TikTok gives bio links at about 1,000
followers or to business accounts.

The form checks availability as they type with `GET /api/creators/code` (30 a minute per user), and a pending application
holds its code.

- **A link**, `/r/<code>`, the same page and sign-in as an invite. It sets `signup_ref = 'creator'`.
- **Typed**, in the free credits page's code box (`POST /api/rewards/redeem`). It works for 14 days after the account was
  made, once, on an account with no referral. It is a normal referral claim from there.

The viewer gets the invite's 25 credits when they send their first builder message. The creator keeps the normal
invite rewards: 25 per friend who starts building (10 a month) and 25 per published bot (no cap). Otherwise their old invite link would pay better than their code. Their `/api/referrals`
link becomes the code's. The old link still works.

## What it costs and what limits it

| Limit | Value | Why this number |
|---|---|---|
| Who sees the offer | 3 active days and a published bot | Founder's "come back more than once". 444 people on 2026-11-02. Soft: anyone can apply at `/creators` |
| Creator free AI | 5 times the free AI for camel-builder and their bots: 500 credits a month (daily amounts, first days included, outside the monthly free tier) | The multiplier follows the current base amounts; never lowers a team-set budget |
| Each new video (`weekDays`) | 7 days | One new video a week keeps the higher limits; videos do not stack |
| Ending DM (`endingNoticeDays`) | 2 days before, every 15-minute round | Time to post the next video. Not sent while one waits |
| Profiles (`maxProfiles` on applications) | 1 to 3 when applying; no cap after approval | Each later profile comes with a video for the team to review; one video waits at a time |
| Videos waiting at once | 1 | Extra videos never added days; each is the team's time |
| A note with a decision (`CREATOR_NOTE_MAX`) | 1,000 characters | The longest DM with one stays under Discord's 2,000 |
| Typing a code | 14 days after sign-up | Typed codes are for new accounts |
| Makers count | Discord account 7+ days old | As rewards.ts: a small barrier to alts, silent |
| Number of creators | None | Approvals are the control. The Creators tab shows AI spent and cost per maker |

Credits use the existing budgets: viewers and invite rewards the 1,000,000-credit referral budget, published-bot rewards
the 1,000,000-credit rewards budget. Past those they wait for the next month.

Expected cost is about $10 to $60 a creator a month, what they'd use with the limit out of the way. The most one can cost
at the base limits is about $2.86 a month under the monthly free tier (500 credits), and was about $51.43 per 30 days for camel-builder plus $38.57 for the shared bots pool with daily free AI (first days and team overrides can raise it). Read the tab's `usd_per_maker` after a
month: it is the number to compare.

## Where people see it

Only people who qualify are shown any of it, and nothing here adds a step for anyone else. Someone who doesn't qualify yet
and opens `/creators` gets the same page and form.

- A card on `/free-credits`, after the invite. It also shows a creator their code and date.
- One line in the paywall, in place of "your bots can earn credits". The paywall opens when someone runs out, which is
  when higher limits matter.
- One announcement above the chat (`creator-2026-11`, ending 2027-03-01), until they apply or close it. It goes before
  the invite announcement: anyone who qualifies has seen that one for days. One bar shows at a time, as always.
- camel-builder knows of it and mentions it only if they ask about making videos or promoting camelBot. It is told not
  to bring it up.

There is no mass DM. DMs go to applicants and creators only: approved, declined, video approved, video not counted,
ending, ended and removed. The approved DM links the camelAI Discord for the role; ending, ended, video not counted and
removed say the role goes too. Approved, declined, video approved and video not counted quote the team's note last,
under "A note from the team:". With the reason "other" and a note, the note replaces the reason's words.
Ending and ended respect "Free credit updates" (`users.notify_referrals`, on unless they turn it off); decisions always
send. Ending and ended notices are claimed before sending and keyed by `active_until`, so each week's date gets its own
notice. Each sent is logged as `creator_notice` with its kind. A video not counted claims the ended notice when it ends
limits, and the ending notice when the date is within 2 days: its own DM already says so.

## Disclosure

Credits are payment: the [FTC's endorsement rules](https://www.ftc.gov/business-guidance/resources/ftcs-endorsement-guides-what-people-are-asking)
count anything of value. So the form asks them to agree to the [video basics](#video-basics), #ad or #sponsored among
them, the page says how, and `creators.disclosure_agreed_at` records it. The Free Credits Terms on the sales site cover the program.

## States

| `status` | `active_until` | What `/api/creators/me` says |
|---|---|---|
| no row, not qualified | | `locked`: nothing links to the page, but it takes an application |
| no row, qualified | | `offer` |
| `pending` | null | `pending`: can edit profiles or withdraw to free them |
| `declined` | null | `declined`: keeps profile claims; can apply again, with `declineReason` |
| `approved` | future | `approved`: can add a new video (one waiting at a time) |
| `approved` | past, a video added before it waiting | `approved`: limits held until the team decides |
| `approved` | past | `ended`: a new video turns limits back on once approved; no new application |
| `removed` | | `removed`: final; the code stops and profiles are freed; can't apply, be approved or extended again |

`limits_on` says whether the last confirmed allowance post was for an active creator. `limits_dirty` is committed
before each post; after success, the transaction updates `limits_on` and clears `limits_dirty`, so a lost answer
leaves a retry mark. A round (every 15 minutes, lease `credits:creators`) posts anyone marked dirty or whose
`limits_on` differs from `status = 'approved' and active_until > now()`.
Between rounds, a check every minute (on the same lease) ends the limits and role of anyone past their date or removed,
and sends the ended DM, so neither outlasts the date by more than a minute. A new video turns them back on at once.
`EndUserCredits.applyAllowances(owner)` is the one place a person's allowances are written. It reads `users.ai_daily_usd`
and the creator row and sends both buckets, so a team-set budget above the multiplied free amount stays and one below it waits underneath.
The five-minute `credits:free-tier` round also reconciles the first-days change and missed writes (docs/credits-handoff.md).

## Operations

`scripts/ops.ts creators`, `/ops/creators`, the ops MCP's `creators` tool and the `/ops` Creators tab (not on read
tokens) show:

- `pending` applications and `waiting_videos` (every waiting video, oldest first, with the creator's date, `held`, and
  `previous`: their last 3 approved videos, to compare). These are what the team answers.
- `creators`: claimed profiles, code, date, `held`, `waiting`, camelCreator role (`discord_role`: on, not_in_server or
  off), link views, sign-ups, sign-ups who messaged, makers, approved video count (`videos`), newest approved video date
  (`last_video_at`), `history` (their last 5 videos of any state, with reason and note: the tab opens a creator's row to these), AI spent in 30 days, and `idle_friends` at 5 or more sign-ups most of whom never messaged.
- `recent_videos`: videos added in the last 14 days, newest first, at most 200, with `state`, `reason`, `note`,
  `decided_at` and `decided_by`.
- `declined`: every declined application, newest first, with `reason`, `note`, `decided_at` and `decided_by`.
- `new_profile` on waiting videos, recent videos and history: the platform, author handle and profile URL the video
  added, or null. Each creator profile has `waiting`: true while a waiting video of theirs added it.
- The summary: totals, `videos_waiting`, `declined` and `usd_per_maker`.

Every person has `username` (their Discord @name) and `discord_url` (`https://discord.com/users/<id>`), to find them in
Discord. The team emails carry the same. Applications and videos show `video_author`/`author` and their check: the CLI
and MCP show `by @handle (link)` or `(lookup)`, or `owner not checked`. New profiles also appear in the Creators tab,
CLI and team email, asking the team to check that the account is the same person and that the video says their code.

Writes, on the operator's word only, each an ops event with the author:

- `scripts/ops.ts creator approve <user> [--code CODE] [--note TEXT]`: refuses removed accounts
- `scripts/ops.ts creator decline <user> [--reason not_about_camelbot|missing_basics|not_found|other] [--note TEXT]`
- `scripts/ops.ts creator extend <user> <days>`: adds days from the later of now and the current date; refuses removed accounts
- `scripts/ops.ts creator remove <user> [reason...]`: final; frees their profile claims
- `scripts/ops.ts creator approve-video <user> <videoId> [--note TEXT]`: a waiting video of an approved creator
- `scripts/ops.ts creator reject-video <user> <videoId> [--reason not_about_camelbot|missing_basics|not_found|not_new|not_yours|other] [--note TEXT]`: defaults to `other`

`not_yours` is for videos only: "We couldn't tell that account is yours. Say your code in the video next time so we know
it's you." A new profile counts only when its video says or shows the creator's code (founder's rule, 2026-11-07); without
the code, Don't count it with `not_yours`. Don't count frees the profile that video added if it was waiting or this reason
is used. The ops event records `freed_profile` (the key, or null).

The operator API writes at `POST /ops/creators` with `{ user, action, author, code?, reason?, days?, video?, note? }` and the operator token.
`user` is an id or unambiguous name. The web uses `POST /api/ops/creators/:user` with `{ action, code?, reason?, days?, video?, note? }`;
it requires a team session and takes the author from it. Actions are `approve`, `decline`, `remove`, `extend`,
`approve_video` and `reject_video` (both with a video id string). `note` goes with approve, decline and both video
actions, and is kept: `creators.decision_note`, `creator_videos.note`.
Both return the creator's current account shape. Reads are `GET /ops/creators` and `GET /api/ops/creators` (team only).

People read their application and 10 newest videos at `GET /api/creators/me`. They apply or edit a pending application
at `POST /api/creators/apply`, withdraw it at `DELETE /api/creators/apply`, and add a video at
`POST /api/creators/videos` with `{ url, profile? }`. `profile` is the confirmed key, such as `tiktok:sky_clips`.
An unclaimed account answers `video_new_profile` until its key is confirmed. Both that error and `profile_taken`
carry `error.profile` (platform, handle and URL); application `video_not_yours` does too. State, a waiting video and
a used video are checked before the new-profile question. A failed owner lookup accepts an unchecked video and
claims nothing, even with a confirmed key. The profile and video are saved together, with the key in
`creator_videos.new_profile`. Applying and adding videos each allow 10 attempts per user per minute.
A video added while one waits answers `video_waiting`. Approved creators, including those whose limits ended, cannot apply again. Declined applicants can reapply with a
fresh queue date and team email. Withdrawal deletes only a pending application and returns their eligibility state.

Codes share a transaction lock with referral and reward code creation, so simultaneous claims across tables cannot
reuse one. The code's unique index settles concurrent creator applications. A typed code works before the exact
14-day anniversary; from that instant it answers `code_new_accounts`.

## Settings

`CREATORS`: `off`, `team` (`OPS_MCP_USERS` and `pw_` owners), or **`on` by default**. Production sets nothing: merging
turns it on. Nobody gets higher limits until the team approves them. Off, the page and offer are hidden, and existing
limits stay until a round runs with it on.
