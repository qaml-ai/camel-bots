# Discord sign-in — implemented locally, portal activation pending

Miguel selected Discord sign-in and authorized read-only Chrome inspection. The server uses Discord's confidential OAuth2 authorization code flow and only `identify`. It exchanges the code at the fixed token endpoint, fetches Current User, derives ownership from the verified stable user ID and discards access/refresh tokens. It requests no email, guild, member, bot or installation permissions. Generated Workers receive neither identity tokens nor the bot Gateway token.

The exact callback is `https://bots.camelai.com/api/auth/callback`. A five-minute private cookie binds one-use state; callbacks rotate host-only secure sessions and redirect only to `/`. Account identity cannot be supplied by browser bodies or changed by usernames. Origin, CSRF, quotas and project isolation remain enforced. Discord is not presented as OIDC; no ID token, nonce or PKCE support is claimed.

Proposed application: reuse existing test application `1556800379226951682` after verifying ownership and current settings. Preserve original Camel application `1555299692039118868`. No duplicate application is needed solely for this prototype. Chrome read-only inspection timed out after eight seconds and no callable browser/computer tool is exposed in this environment. Neither application's name, owner, callback list or current settings was verified; no portal mutation occurred.

Before activation, inspect the selected application and add only the exact callback while preserving existing callbacks and bot settings. Login does not require changing Public Bot, privileged intents, installation permissions or the Gateway token. Configure its public client ID and deliver its existing OAuth client secret privately to the web service's named `discord-oauth.secret` systemd credential. Creating/resetting an OAuth client secret requires confirmation at that action; do not reset the bot token. No real credentials were read, created or transferred for these tests.

Tests use a synthetic fixed-endpoint provider and actual HTTP routes: code exchange, minimal scope, safe profile handling, forged/replayed/expired callbacks, session rotation, two-account access denial, CSRF/Origin, invalid responses, network/size rejection and configured abort signals and generic errors without provider-token leakage. This proves local behavior, not live Discord callback registration or public TLS routing. The optional OIDC adapter remains available separately.

Public signup does not automatically authorize broker tenant/guild/channel allowances or install a Discord bot. The public pilot remains fixture-only with paid inference, source publishing and live Gateway disabled until separately authorized.

References: [Discord OAuth2](https://docs.discord.com/developers/topics/oauth2), [Current User](https://docs.discord.com/developers/resources/user#get-current-user).
