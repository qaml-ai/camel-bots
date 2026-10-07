# BYOB profile local verification

Date: October 7, 2026. Base: `8136e0d3b367819926a8b8d1a8997f54c4ae2841`.

Worktree: `/Users/miguelsalinas/Documents/Codex/2026-10-07/task-11/camel-bots-profile`.

- `npm run check`: exit 0. Main suite: 280 tests, 279 passed, one existing skipped test, zero failures/cancellations. Formatting, shell syntax, TypeScript/Vite build and the five existing browser E2E checks passed.
- Final focused regression after handling malformed/null 429 JSON: `node --import tsx --test tests/byob-profile.test.ts tests/byob-profile-tools.test.ts tests/byob-profile-ui.test.ts`: 17 passed, zero failures/skips.
- Final `tsc --noEmit`, `npm run lint` and `git diff --check`: passed.

Transport, owners, applications, private tokens, grants and provider responses in these tests are synthetic. Tests use an isolated local SQLite/Unix fixture and restricted runtime/browser fixtures. No real credential is read; no live Discord bot profile, shared Camel profile, cloud resource, grant, deployment or remote Git ref is changed. Shared and publish checkouts are untouched.

Security coverage includes owner/managed/reserved identity denial, generation fences, ownership transfer and 401 revocation, disconnect/rotation during in-flight requests, stale 401 preservation, body/image bounds, fixed Discord URLs, public result projection, exact session/origin/CSRF requirements, a five-second abort deadline, one PATCH with no retry, fractional/global/malformed cooldowns, bounded identity concurrency and optional-adapter fallback. The browser verifies human confirmation, current generation/CSRF payload and Edit in Discord fallback.

The additive tools adapter is supplied separately for reviewed integration; it registers no catalog and creates no access grant. It stays outside the ChatGPT plugin's phase-one allowlist.
