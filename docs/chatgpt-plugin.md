# Camel Bots ChatGPT plugin: local phase 1

This is a separate, tools-only Camel Bots capability from committed base
`8136e0d3b367819926a8b8d1a8997f54c4ae2841`. It does not update the camelRun
plugin or the existing Discord sign-in implementation. Local source is ready for
integration review. No public OAuth endpoint, provider configuration, ChatGPT
installation, server registration, real token issuance, submission, publication
or deployment was performed by this worker.

## Implemented boundary

`server/chatgpt-mcp.ts` registers `/chatgpt/mcp` independently of the existing
manual `/mcp` endpoint. It uses the installed MCP SDK's stateless Streamable HTTP
transport, a 32 KiB body limit, exact host/origin checks, bounded request rates,
strict shared action schemas and an explicit 13-tool base allowlist. Injecting
the configured BYOB platform's `listDiscordProfiles` helper adds exactly one
read-only tool, `camel_list_discord_profiles`, for a total of 14. The allowlist
cannot automatically inherit future builder or BYOB profile tools. It includes
the existing read, source-save, test, rehearsal, publish, stop and reconcile
actions. `camel_build_bot` is neither advertised nor executable, and any token
containing `build` or an unknown scope is rejected before execution.

The optional metadata tool accepts only `{projectId: UUID}` and requires the
intersection of provider and existing human `read` consent. The dispatcher derives
the owner from the validated OAuth link and checks both that link and project
ownership before and after asynchronous platform I/O. Only validated public BYOB
identity/profile metadata is returned, with a canonical Discord application Bot
page URL. Credentials, internal records, foreign projects and unimplemented
browser links fail closed. Names and avatars can be changed in the signed-in
browser editor or Discord. `camel_update_discord_profile` remains unavailable
under every scope: model-supplied `confirm: true` cannot prove human confirmation,
and hosting deployment consent does not authorize profile changes.

ChatGPT authors source in the conversation; the tools write, test and publish it
through the existing owner-bound service. Existing quotas, immutable releases,
source compare-and-swap checks, idempotent operation fingerprints and deployment
fences remain authoritative. `camel_runtime` refreshes and saves a cache, so this
catalog marks it mutating. Deployment remains an external, destructive action.
No resources, embedded ChatGPT UI, opener tool, generic filesystem access or
ChatGPT item deep links are implemented.

## Provider contract and discovery

The MCP resource is the exact configured HTTPS origin plus `/chatgpt/mcp`.
Protected-resource metadata is served at
`/.well-known/oauth-protected-resource/chatgpt/mcp`; every authentication
challenge advertises that URL. Normal scopes are `read write`; deploy is requested
incrementally when needed. Every tool declares its scope both on the wire and in
the backward-compatible `_meta.securitySchemes`. The installed MCP client's
ToolSchema strips the nonstandard top-level field, while raw responses and
`_meta` preserve it. Tool-level scope/auth failures carry
`_meta["mcp/www_authenticate"]` with an error and description.

The authorization server is external. Camel advertises its exact issuer, rather
than impersonating or copying its discovery documents. The configured provider
must supply OIDC discovery, authorization-code flow, S256 PKCE, issuer
identification on success/error callbacks, token endpoint methods, a signature
verification JWKS, verified-email UserInfo and authenticated introspection. The
adapter uses installed `openid-client` 6.8.8 for signed OIDC verification,
state/nonce/PKCE and introspection; it never decodes an unverified JWT.

Use a **predefined ChatGPT OAuth client**, registered only after separate
authorization, and a separate confidential Camel account-link client. Copy the
actual callback displayed in OpenAI management into the provider allowlist. Do
not guess a callback ID, create clients dynamically from browser requests, or
use the account-link client as a permitted MCP client. CIMD/DCR are provider
options for later configuration; this implementation does not fetch arbitrary
client documents or register any clients.

For the ChatGPT client, configure resource indicators on both authorization and
token exchange, and issue only this MCP resource's audience. Enable `openid` and
`email`, while denying `build` for this client. The provider performs actual
ChatGPT consent, code exchange, access/refresh issuance, refresh rotation and
family revocation. Camel stores none of those tokens and exposes no custom token
endpoint. The provider's published UserInfo endpoint supplies truthful verified
email for workspace-domain restrictions; Camel does not fabricate email claims.

Introspection must return `active: true`, `token_type: "Bearer"`, exact `iss`,
`sub`, exact configured ChatGPT `client_id`, this sole `aud` (string or singleton
array), integer `iat` and `exp`, optional integer `nbf`, and an allowed scope
string. Access lifetime must be at most one hour. It must also return the OIDC
`auth_time` claim for the **original interactive authentication** and preserve
it through refresh. This is a required provider integration extension to RFC
7662, not a claim that every provider supplies it by default. It must not reset
to the current time on refresh. Camel requires fresh authentication strictly
after local consent/reconsent, so refreshing an old family cannot regain access
after reconnection. Configure fresh interactive authentication for newly linked
and scope-upgraded ChatGPT authorization. Missing claims fail closed. Provider
rotation, remote revocation and this claim behavior still need real verification.

## Owner linking and lifecycle

1. Sign in to the existing Camel website and open `/chatgpt/connect`. Choose
   account-wide `read`/`write` and optionally `deploy` permissions.
2. The server starts a separate ten-minute account-link flow tied to that Camel
   session. A dedicated Secure/HttpOnly/Lax flow cookie handles the cross-site
   provider callback without relaxing the existing Strict sign-in cookie.
3. The provider proves its subject with a signed OIDC response and verified
   UserInfo. Tokens and email are discarded. On the returned same-origin page,
   explicitly allow access to the same signed-in Camel account. Deploy permission
   has a separate mandatory acknowledgement. Session/origin/CSRF and owner are
   rechecked, including after provider I/O; callback/state replay is rejected.
4. Install/connect the separate plugin and freshly authenticate the **same
   provider account**. Tokens resolve its exact issuer/subject to the existing
   Camel owner. No email matching, new derived Camel owner, model-provided tenant
   selector or generic runner credential is used.

Owner links are independent of browser-session expiry and last for 30 days.
Signing out of the website does **not** disconnect them, as the consent page
states. Disconnect on `/chatgpt/connect` or the owner-bound revoke API stops
future access immediately. Provider refresh cannot bypass a revoked local link;
after reconnection it also cannot bypass the authentication-time cutoff. A
revoked principal tombstone retains its original owner and stable connection ID;
it cannot be reassigned to a different Camel account. At most five active links
per owner, 10,000 retained principals, five pending flows per owner and 1,000
global pending flows are allowed.

Every request re-introspects the access token. Every action, cached-operation
entry and result checks the local link revision/expiry again. Local consent is
intersected with token scopes; a provider token cannot widen it. Disconnect does
not roll back accepted work. `ChatGptLinks.revokeOwner(owner)` is the integration
hook for account compromise/deletion; invoke it from a trusted existing account
security path, never from model arguments. No existing login/logout route was
changed during the incident. The account-security event wiring remains a review
item for the integration owner.

## Configuration and integration

Apply/reconcile [chatgpt-integration.patch](chatgpt-integration.patch) to the
integration owner's current `app.ts` and `index.ts`. The patch adds only the
optional configuration, registration beside the existing MCP and returned
`chatgptLinks` hook. It deliberately leaves login-owned source files untouched.
Use `git apply --check` before applying; other workers' app hunks may require
manual reconciliation.

For the optional metadata capability, first integrate the separately reviewed
`server/byob-profile-metadata.ts` helper and local/remote platform exports. Add
`listDiscordProfiles: discordPlatform.listDiscordProfiles` to the registration options
inside `createApp`, using the actual configured platform. The callback signature
is `(scope: ProjectScope) => Promise<DiscordProfileMetadata[]>`; the MCP result is
`{profiles: [...]}`. The platform exposes it only when BYOB is configured. Do not
put it in environment/provider configuration, default grants, BuilderActions or
generated-worker capabilities. Omitting the helper preserves the 13-tool catalog. The narrow
[chatgpt-profile-integration.patch](chatgpt-profile-integration.patch) applies to
integration base `20fdbc6e` after the platform/helper commits are integrated;
reconcile manually if registration has changed.

Configuration is disabled unless `CHATGPT_PLUGIN_ENABLED=true`. A later
authorized operator must configure all of:

| Setting                            | Required meaning                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------- |
| `PUBLIC_ORIGIN`                    | Exact existing approved public HTTPS origin                                       |
| `CHATGPT_OAUTH_ISSUER`             | Established provider's exact canonical issuer                                     |
| `CHATGPT_OAUTH_LINK_CLIENT_ID`     | Dedicated confidential account-link client                                        |
| `CHATGPT_OAUTH_LINK_CLIENT_SECRET` | Server-only secret supplied through an approved credential path                   |
| `CHATGPT_OAUTH_CLIENT_IDS`         | Comma-separated exact predefined ChatGPT clients; no linking client or whitespace |
| `CHATGPT_PUBLISHED_LISTING_URL`    | Optional exact **actually published** `https://chatgpt.com/plugins/...` URL       |

The startup adapter currently accepts the secret through the process environment;
the deployment owner should add the approved systemd credential supply path
before activation. It reads no Discord credential and supplies no browser/tool
secret. No credential files were inspected during development.

The website connection page and `/api/chatgpt/plugin` expose **Open in ChatGPT**
only for that explicit published-listing setting. No generic directory,
developer portal, inferred app ID or invented listing is substituted. URL
validation cannot prove publication; copying and verifying the real listing is
an operator responsibility. No button is rendered in the current unconfigured
state. The integration owner may link the site's agent-access navigation to the
connection page once enabled.

## Package source and review readiness

`plugins/camel-bots` contains the separate portable `plugin.json`, authoring
skill and offline packaging script. The manifest includes truthful supported
behavior, three concise starter prompts, release notes, and exactly five
positive/three negative review cases. Every public review case is **Not run**.
No developer name, country/commerce declaration, policy URL, demo URL, app binding
or publisher verification was invented.

After separately verifying the deployed OAuth MCP endpoint, run:

```sh
node plugins/camel-bots/build-package.mjs VERIFIED_HTTPS_CHATGPT_MCP_ENDPOINT OUTPUT.zip --endpoint-verified
```

The script builds a single `camel-bots/` directory with `plugin.json`, real
portable `mcp.json` and the skill. It excludes dependencies, code, secrets,
symlinks and app bindings and replaces previous ZIP content. Offline tests build
and inspect a **synthetic fixture-only** ZIP, then remove it. They do not verify
the deployed endpoint or the portal schema. No final public upload ZIP was built:
this newly added endpoint is not deployed/verified. The Plugin Creator
[package guidance](https://developers.openai.com/plugins/deploy/submission)
requires actual MCP configuration for the public package.

Before public review, obtain verified publisher identity, country and commerce
decisions, four product-specific HTTPS pages (website/support/privacy/terms),
actual icon assets, a dedicated reviewer fixture with working access, a recorded
demo and release-specific test evidence. Policy text must reflect retained
source/data and real recipients/retention; do not promise immediate deletion.
Complete domain verification, OAuth setup, scans and publisher attestations only
under separate authorization. The package's draft status does not imply approval
or publication.

See [chatgpt-review.md](chatgpt-review.md) for the unrun cases and demo plan, and
[chatgpt-validation.md](chatgpt-validation.md) for local engineering evidence.

## Official contracts checked

Verified 7 October 2026 against official pages: [OpenAI authentication](https://developers.openai.com/plugins/build/auth),
[tool metadata/reference](https://developers.openai.com/plugins/reference),
[submission](https://developers.openai.com/plugins/deploy/submission), and
[MCP authorization](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization).
Provider implementation, local engineering tests, public-host verification and
real ChatGPT review are separate evidence categories.
