# Local phase-1 validation — 7 October 2026

Base: `8136e0d3b367819926a8b8d1a8997f54c4ae2841`.
Worker branch: `chatgpt-plugin-phase1` in an isolated worktree. Existing shared
checkouts and dirty login work were not edited. `app.ts`, `index.ts`,
`auth-oidc.ts`, `auth-discord.ts` and `builder-actions.ts` remain byte-identical to
this base in the implementation commit. App/index wiring is a separate patch.

## Completed checks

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

Reusable wiring regression: after composing the app/index integration patch, run
`node --import tsx --test tests/chatgpt-wiring.integration.ts`. It uses the real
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
