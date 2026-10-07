# Sign-in failure diagnostics

The public callback returns the same generic 401 on failure. It consumes the
persisted challenge once before any provider exchange. Five-minute challenge
expiry, host-only Secure/HttpOnly/SameSite=Lax cookies, exact callback origin,
state validation, identify-only login, stable account ownership and session
rotation remain enforced. SQLite challenges and sessions survive a web restart.

The web journal emits `signin_failed` with a fixed failure category and the
booleans `cookiePresent` and `challengeFound`. Production emits at most one
event per category per minute. It never logs a request URL, authorization code,
state, cookie, secret, provider response or exception object. Diagnostic sink
failure cannot change the callback's authentication behavior.

| Category                                         | Investigation                                                                  |
| ------------------------------------------------ | ------------------------------------------------------------------------------ |
| `challenge-cookie-missing`                       | Browser cookie acceptance, same host and top-level callback navigation.        |
| `challenge-missing`                              | Replayed callback, concurrent browser flows, or previously consumed challenge. |
| `challenge-expired`                              | More than five minutes elapsed since starting authorization.                   |
| `callback-size` / `challenge-invalid`            | Bounded callback or persisted challenge validation failed.                     |
| `callback-binding`                               | Callback origin/path, denial, duplicate parameters or state mismatch.          |
| `token-request`                                  | Token endpoint network failure or timeout.                                     |
| `token-response`                                 | Token endpoint HTTP, content type, bounded body or JSON failure.               |
| `token-schema`                                   | Returned token shape or required identify scope did not validate.              |
| `user-request` / `user-response` / `user-schema` | Current User transport, response or identity validation.                       |
| `human-account`                                  | Provider identifies a bot account.                                             |
| `identity-provider`                              | Unclassified trusted identity provider failure.                                |
| `account-admission`                              | Stable owner validation, account admission or session issuance.                |
| `authorization-flow`                             | Separate existing guild/directory/enrollment flow failed its checks.           |

Use a fresh user authorization flow after a failure; never replay a consumed
callback or disable state/CSRF checks. Do not rotate credentials or broaden
scopes based only on the generic error. Compare service restart time, public
origin, safe code hashes and category before proposing a repair. This logging
change is diagnostic and does not itself repair a provider or browser failure.

The refined token-schema category carries only an allowlisted field, presence,
JSON type and validation issue code. The live failure identified `scope` as a
present string rejected by the original exact `identify` literal. Its value
was never logged, so extra grants versus spacing was not determined.

The compatibility repair requires `identify` in a bounded, valid
space-delimited scope list and tolerates ASCII space variation. A response with
additional grants provides no additional application authority: login still
requests only `identify`, calls only Current User, verifies a human ID and
discards the token and all other profile fields. Missing identify, malformed or
oversized scope lists, invalid tokens, non-Bearer token type and invalid expiry
continue to fail closed. Callback binding, one-use challenges and sessions are
unchanged. The approved one-file repair rollout passed exact hash and health
checks. Fresh login verification is still required before claiming recovery.
