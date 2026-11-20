# Roblox: ctx.roblox and the link page

For operators. What bots get (`ctx.roblox`, docs/guides.md "Roblox"), what camel keeps, and how to turn on linking with
Roblox's sign-in.

## What it is

- **Reads** (src/app/roblox.ts): users, avatars, a user's groups and ranks, groups with their roles, games. Public
  Roblox APIs, no key. Roblox limits each IP address per minute per endpoint (users.roblox.com `/v1/users/:id` 30,
  groups.roblox.com `/v2/groups` 60), and every bot on a node calls from the same few NAT addresses. So each node
  caches reads (a user 10 minutes, their groups 1 minute, a game 1 minute, a missing one 1 minute), sends one request
  for the same read made at once, and keeps each endpoint's window from Roblox's `x-ratelimit-*` headers: a call waits
  up to 3 s for it to turn, else fails "Roblox's rate limit for … is used up: try again in N s" without asking Roblox.
- **Links** (roblox_links, migrations/139): one Roblox account per Discord user, made by the person on
  `https://bots.camelai.com/roblox/link` (src/api/roblox-link.ts), read by bots with `ctx.roblox.linked(user)` for the
  event's person or members of the bot's servers. Discord's sign-in says who they are; Roblox's sign-in (OAuth 2.0,
  `openid profile`, PKCE) or a five-word code in their profile's About says which Roblox account is theirs. Neither
  token is kept: Roblox's is revoked at once, and Discord's is dropped unrevoked (below). camel keeps the Discord id,
  the Roblox id, name and display name, how it was proved, and when. The person unlinks on the same page. Logs:
  `{"type":"roblox_link","outcome":…}` (discord_ok, linked, unlinked, code_started, code_missing, and the failures).
- **Discord's step** (since 2026-11-20) uses the website's sign-in app (`DISCORD_SIGNIN_CLIENT_ID`), not camelBot,
  so it keeps working while camelBot can't be approved (as during the 2026-11-17 quarantine). Without a sign-in app
  (dev, tests) it uses camelBot. It asks for `identify` only and comes back through main sign-in's redirect
  (`/auth/discord/callback`, which every app the website signs in with lists), so it needs no portal change; that
  route hands states of kind `rblx` to the link page before main sign-in looks at them. It makes no camel bots account
  or session. Like main sign-in it uses PKCE and a start cookie (`__Host-camel_rblx_start`, one at a time):
  it finishes only in the browser it started in, so a link to someone else's finished step can't make a browser
  "be" that Discord account and link it to the victim's Roblox account. Anywhere else the page says "Start again here"
  (or, in a browser it already knows, goes back to that browser's own page).
  Both callbacks (Discord's and Roblox's) answer only with redirects, never a page at their own address: a code is
  bound to the PKCE challenge of the link it was opened with, not to its state, so a code left in the address bar
  could be pasted back to whoever sent the link and used with their state. Their redirects back to this site end in "#",
  so a fragment isn't carried on either. A code that comes back to the wrong
  browser is also spent when it can be (Roblox's grant revoked). People
  who approved camelBot but never the sign-in app see Discord's consent screen once. Discord's token isn't revoked:
  Discord's revoke ends every token of the person's authorization of that app, and their website sign-in shares it.
- **Rank changes** (`ctx.roblox.setRank`): manifest opt-in `robloxRanks` (on the publish card), with the group owner's
  Open Cloud API key in the bot's secrets (ROBLOX_API_KEY by default). Open Cloud's PATCH
  `/cloud/v2/groups/:group/memberships/:user`. Each is a ledgered action (discord_actions `robloxRank`, target
  `group:user`), 120 a minute per bot by default, and the moderation breaker's `ranks` kind: past 60 in 10 minutes it stops
  (moderation-breaker.md).

## Turning on Roblox's sign-in

Without `ROBLOX_CLIENT_ID` and `ROBLOX_CLIENT_SECRET` the link page offers only the profile code. With both, it offers
"Link with Roblox" first. Nothing else changes.

1. **Make the OAuth app** at https://create.roblox.com/dashboard/credentials?activeTab=OAuthTab (Creator Dashboard, OAuth 2.0
   Apps), signed in as the Roblox account that should own it. Create OAuth App, named "camel bots".
   - General: entry link `https://bots.camelai.com`, privacy policy `https://camelai.com/bot/privacy`, terms
     `https://camelai.com/bot/terms`, a description ("Links your Roblox account to your Discord account for camel
     bots in your servers") and the camel picture.
   - Permissions: redirect URL **`https://bots.camelai.com/roblox/link/callback`** (exactly), scopes **openid** and
     **profile** only.
   - Save, copy the client id, and generate the client secret (Roblox shows it once).
   - If Roblox limits an unreviewed app to a few users, submit it for review; until then only those users can link
     with Roblox's sign-in, and everyone else can still use the code.
2. **Merge** the change that adds the secrets (it changes no task definition).
3. **Create the two secrets**: `infra/apply.sh`. The plan lists exactly
   `create aws_secretsmanager_secret.optional["ROBLOX_CLIENT_ID"]` and `…["ROBLOX_CLIENT_SECRET"]`, 2 to add.
4. **Set them**, from the clipboard so they're in no shell history:

   ```sh
   pbpaste | infra/secrets.sh set ROBLOX_CLIENT_ID       # with the client id copied
   pbpaste | infra/secrets.sh set ROBLOX_CLIENT_SECRET   # with the secret copied
   infra/secrets.sh status                               # set  ROBLOX_CLIENT_ID, set  ROBLOX_CLIENT_SECRET
   ```

5. **Wire them in**:
   `ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' infra/apply.sh inject_roblox_oauth=true`
   (the plan: both task definitions replaced, `aws_iam_role_policy.task_execution_secrets` updated; apply.sh refuses
   while either secret has no value), then roll as manual-secrets.md step 6.
6. **Check**: open https://bots.camelai.com/roblox/link, sign in with Discord, and the page shows "Link with Roblox";
   link and unlink your own account. The logs show `roblox_link` `discord_ok`, `linked` (`via` oauth), `unlinked`.

Rollback: `infra/apply.sh inject_roblox_oauth=false` (same ALLOW_DESTROY) and roll: the page goes back to codes only;
links made stay.

## When something is wrong

- "Roblox's rate limit … try again" in many bots' logs: the node's addresses are spent for that endpoint. The cache
  keeps repeated reads off it; a bot looping over thousands of users is the usual cause (`scripts/ops.ts bot <id>`).
- Linking fails at Roblox's step: `roblox_link` `roblox_exchange_failed` with Roblox's status. A 400/401 is the client
  id or secret (rotated in Roblox's dashboard?) or the redirect URL not matching exactly.
- `roblox_wrong_person`: a sign-in finished in another Discord account's browser; refused by design.
- `discord_other_browser` (with `spent`, `device`, `inApp`): Discord's step came back to a browser it didn't start in;
  refused by design ("Start again here"). A phone that opens Discord's app and returns in another browser does this
  once; starting again from that browser works. Main sign-in sees about 1 in 300 come back in another browser, but
  people here mostly start from a bot's button inside Discord on a phone, so read this by `device` and `spent` (Discord's
  own link browser doesn't name itself, so `inApp` is empty there). A browser already signed in on this page goes back
  to its own page instead. Many
  at once could be someone sending people their finished step.
- `discord_consent`: someone who never allowed the sign-in app was sent to Discord's consent screen (once each).
- `roblox_userinfo_failed`: Roblox took the code but didn't say which account it was.
- `discord_exchange_failed` with Discord's `error`: `invalid_grant` is a used, expired or mismatched code (PKCE, the
  redirect); `invalid_client` is the app's secret. A callback opened twice logs one too (its code was spent).
  `discord_me_failed`: Discord took the code but didn't say who it was for.
- `discord_expired` with `reason`: `expired` (over 30 minutes), `old_state` (started before 2026-11-20, through the
  install callback), `other_app` (started with another Discord app, as when the sign-in app changes), `other_callback`.
  The page says to start over.

## ER:LC (PRC's private server API)

- **Reads and commands** (src/app/erlc.ts): `ctx.roblox.erlc(secret?)`, the private server's key in the bot's secret
  ERLC_SERVER_KEY. A read is one `GET /v2/server` with every part, kept 5 s per server and shared. PRC's windows
  (`X-RateLimit-Bucket`, `-Remaining`, `-Reset`) are kept per bucket; a 429 stops that bucket for its whole Retry-After
  (PRC blocks clients that ask again sooner); a key refused three times in a row rests 10 minutes (PRC blocks clients
  that keep failing; the owner regenerated it). `command()` needs the manifest's `erlcCommands` (publish card), is
  ledgered, and bans, kicks and unbans count toward the breaker's `erlc` kind (moderation-breaker.md).
- **Log feed** (src/app/erlc-feed.ts, erlc_feeds and erlc_servers): released bots with `erlc` and an `erlc` handler, not
  paused and in a server. Every node syncs them each minute and reads due servers every 10 s (claims, `skip locked`),
  one read per server for every bot hearing it, delivering new entries (50 an event) through the inbox. Failures
  back off up to 10 minutes (`erlc_feed_failed` in the logs; `erlc_servers.last_error`). It runs only with
  ERLC_API_KEY; without it a release with an `erlc` handler is refused, saying so.
- **Why ERLC_API_KEY**: PRC answers requests made without an application key for many servers from one address with
  403 code 2005, and says shared addresses aren't supported. Every bot on a node shares its NAT addresses, and about
  13 of our busiest bots poll ER:LC today. A **public application** (free, PRC's API dashboard) gives the key; reads
  then share one per-application limit. Its commands need each server's owner to authorize the app
  (`https://api.erlc.gg/server-owners/server/<internal id>/authorize/<app id>`, the internal id being the key's part
  after the dash) unless PRC designates it a **large application** (100+ servers regularly using it, a ticket in the
  PRC Discord): apply for that only once camel bots serve 100 servers.

### Turning on the ER:LC key

1. At PRC's API dashboard (https://api.erlc.gg/developers/applications), signed in as camel's account, create an
   application "camel bots": description, features (reads, log events, commands for owners' bots), privacy policy
   `https://camelai.com/bot/privacy`, terms `https://camelai.com/bot/terms`. Copy its global API key (shown once).
2. After the merge: `infra/apply.sh` creates `camel-bots/ERLC_API_KEY` (1 to add), then
   `pbpaste | infra/secrets.sh set ERLC_API_KEY`.
3. `ALLOW_DESTROY='aws_ecs_task_definition.app["nodes"] aws_ecs_task_definition.app["gateway"]' infra/apply.sh inject_erlc_api_key=true`,
   then roll (manual-secrets.md step 6).
4. Check: the logs have no `erlc_unauthenticated_refused`; a bot with an `erlc` handler publishes; `erlc_servers` rows
   get a `name` and no `last_error`.
