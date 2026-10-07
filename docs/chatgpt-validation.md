# Local phase-1 validation — 7 October 2026

Base: `8136e0d3b367819926a8b8d1a8997f54c4ae2841`.
Worker branch: `chatgpt-plugin-phase1` in an isolated worktree. Existing shared
checkouts and dirty login work were not edited. `app.ts`, `index.ts`,
`auth-oidc.ts`, `auth-discord.ts` and `builder-actions.ts` remain byte-identical to
this base in the implementation commit. App/index wiring is a separate patch.

## Initial phase-1 checks

| Check                                                                                                  | Result                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                                                                                        | Passed: 275 unit tests, zero failures, one Linux-only physical gVisor skip; formatting, TypeScript/Vite build and five browser checks passed |
| `node --import tsx --test --test-concurrency=1 tests/chatgpt-*.test.ts tests/chatgpt-package.test.mjs` | 13 passed, zero failed/skipped                                                                                                               |
| `node --import tsx --test tests/chatgpt-consent.e2e.ts`                                                | One real Chromium flow passed; all provider/HTTPS requests intercepted, no external network                                                  |
| Exact `docs/chatgpt-integration.patch`                                                                 | `git apply --check` passed on base; applied to a disposable archive of base in `/tmp`, which typechecked                                     |
| Applied-patch session wiring harness                                                                   | Actual existing Camel session/origin/CSRF flow, owner-bound draft creation and returned `revokeOwner` hook passed using a synthetic provider |
| `prettier --check plugins/camel-bots`                                                                  | Passed; plugin files are outside the default repository lint glob                                                                            |

The full check required authorized local execution because the default execution
sandbox denies loopback/Unix-socket listeners and blocks native Mac workerd tests.
The first restricted attempt failed on those environmental restrictions and was
stopped. The authorized full check passed. Mac tests retain the repository's
restricted worker sandbox; model-authored code is never executed on the control
host. Native Linux gVisor/cgroup physical enforcement was not run on this Mac.

Full log from this worker: `/tmp/camel-bots-chatgpt-check-final.log`.
Targeted log: `/tmp/camel-bots-chatgpt-targeted.log`.
Consent browser log: `/tmp/camel-bots-chatgpt-browser.log`.
These contain synthetic test results, not production connection evidence.

## Optional profile metadata follow-up

The plugin follow-up was tested on `fbdebb52` with unchanged temporary copies of
the profile owner's helper from commit `dbd14d9` and its existing profile/image
schemas. Those dependencies are not included in the plugin commit; the integration
owner must pick the profile feature/helper before this follow-up. No platform,
app/index, login or BuilderActions files were edited by this worker.

| Check                                    | Result                                                                                                              |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `npm run check`                          | 279 unit tests passed, zero failed, one Linux-only skip; formatting, TypeScript/Vite and five browser checks passed |
| Targeted ChatGPT/OAuth/package suite     | 17 passed, zero failed/skipped                                                                                      |
| Real Chromium consent/disconnect flow    | One passed with intercepted synthetic provider requests                                                             |
| Plugin formatting and `git diff --check` | Passed                                                                                                              |

New regressions prove 14 configured/13 unconfigured tools, strict UUID-only input,
read consent/token scope intersection in both directions, owner isolation before
helper invocation and revocation/project deletion fencing after async reads.
Unsafe URLs, secret fields, managed identities and arbitrary editor links fail
closed. Profile updates and paid builds remain unavailable under read, write,
deploy and combined scopes, with zero BuilderActions dispatches or model spend.
Read consent now explicitly mentions connected bot profile metadata.

Logs: `/tmp/camel-bots-chatgpt-profile-check.log`,
`/tmp/camel-bots-chatgpt-profile-targeted.log`, and
`/tmp/camel-bots-chatgpt-profile-browser.log`. Root app injection and the combined
local/remote BYOB platform flow still require integration-owner validation.
No real provider, Discord profile mutation or public review case was run.

Reusable wiring regression: after composing the app/index integration patch, run
`node --import tsx --test tests/chatgpt-wiring.test.ts`. It uses the real
`createApp` login/session and CSRF path, synthetic provider responses and injected
HTTP; it also rejects foreign-owner source, checks the 13-tool catalog and proves
the returned `revokeOwner` hook fences a cached mutation retry. It passed against
the disposable patched base. The `.integration.ts` suffix keeps it out of the
unwired worker branch's default unit glob; it deliberately fails if wiring is
absent. It activates no provider, creates no external grants and opens no sockets.

## Security coverage

The real installed OIDC SDK verifies synthetic signed responses, issuer,
audience, nonce, state, PKCE and verified-email UserInfo. Tests reject forged
signatures, mismatched identity subjects, absent/unverified email, missing issuer
identification, absent S256 and insecure endpoint metadata.

MCP tests reject inactive/expired/future/malformed claims, wrong issuer/client,
foreign or multiple audiences, missing authentication time, overlong lifetimes,
unknown/duplicated/build scopes, manual bearer tokens, hostile origins/hosts,
session IDs, batches and oversized requests. All 13 advertised tools have
individual safety hints and OAuth scope metadata. Runtime is marked mutating.

Two owners cannot read each other's source or reassign an existing provider
principal. Provider scopes cannot widen stored human consent. Source-create
operation retries remain idempotent; cached operations cannot bypass disconnect.
No paid-model reservation is created by unsupported builder requests. Revocation
during an asynchronous action suppresses its results, and revocation during
provider exchange cancels the processing flow. Token refresh cannot revive a
revoked link or an older authentication family after reconnection.

Consent tests reject absent flow cookies, replayed state, missing CSRF,
cross-origin mutation, changed sessions and missing separate deployment consent.
They exercise pending-link/active-link capacity and expiry. Chromium verifies the
Strict sign-in cookie stays off a distinct-site provider/callback, the dedicated
Lax flow cookie reaches the callback, same-origin script obtains current CSRF and
session for consent, and a visible Disconnect button revokes the owner link.
No provider principal, email, token or secret appears in the consent page.

The installed MCP SDK client initializes, lists tools and invokes owned actions
through synthetic Streamable HTTP. Raw wire securitySchemes and the compatible
`_meta` copy are verified. The offline package test inspects actual ZIP inventory,
manifest lengths, skill, real generated endpoint field and exactly five positive
and three negative review cases; it rejects app bindings/credential artifacts and
unverified endpoint input. Its synthetic ZIP is removed after the test.

## Evidence limits and activation blockers

No real provider discovery, registration, credential reads, token creation,
refresh/revocation call, live Discord action, public submission, publication,
push or deployment occurred. The public endpoint, predefined clients/callbacks,
server-only credential delivery, provider refresh-family/auth_time behavior,
verified UserInfo, actual ChatGPT connection and review scan remain unverified.

The API/direct-module tests use synthetic provider responses, not provider
conformance certification. The Chromium test proves web consent/cookie behavior,
not real ChatGPT OAuth linking. The app/index patch is validated on base; the
integration owner must reconcile it with newer worker hunks and run the combined
suite. Trusted account-compromise/deletion paths must call `revokeOwner` before
public activation. Main-site navigation copy/linking may be added when enabled;
the new connection page already shows the published-listing button only for its
explicit configured URL.

The publisher/listing/icon/policy/reviewer/demo facts in `chatgpt-review.md`
remain missing. All eight public review cases are **Not run**. No public upload
ZIP was produced with an invented or unverified MCP URL.
