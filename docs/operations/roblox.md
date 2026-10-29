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
  event's person or members of the bot's servers. Discord's sign-in (camel's app, `identify` only, through the install
  callback: no new redirect in Discord's portal, no camel bots account) says who they are; Roblox's sign-in (OAuth 2.0,
  `openid profile`, PKCE) or a five-word code in their profile's About says which Roblox account is theirs. Both
  tokens are revoked at once: camel keeps the Discord id, the Roblox id, name and display name, how it was proved, and
  when. The person unlinks on the same page. Logs: `{"type":"roblox_link","outcome":…}` (discord_ok, linked, unlinked,
  code_started, code_missing, and the failures).
- **Rank changes** (`ctx.roblox.setRank`): manifest opt-in `robloxRanks` (on the publish card), with the group owner's
  Open Cloud API key in the bot's secrets (ROBLOX_API_KEY by default). Open Cloud's PATCH
  `/cloud/v2/groups/:group/memberships/:user`. Each is a ledgered action (discord_actions `robloxRank`, target
  `group:user`), 30 a minute per bot, and the moderation breaker's `ranks` kind: past 60 in 10 minutes it stops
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
