# Editing a private Discord bot profile

The BYOB identity panel includes an editor for an owned, ready private bot. The user explicitly confirms that name/avatar changes apply across all Discord servers. The Camel project name remains separate. Shared managed Camel identities cannot enter this path. The always-available **Edit in Discord** link opens the verified application's Bot page; unavailable adapters and Discord restrictions produce a useful fallback.

## Trusted path

`POST /api/bots/:projectId/byob/:identityId/profile` uses the existing signed-in owner, exact origin, same-origin Fetch Metadata and CSRF guard. Strict input requires `credentialGeneration`, `confirm: true`, and at least one of `username` or `avatar`; omitted avatar preserves it, `null` removes it. The browser never sends owner hints, credentials, secret references or media URLs. Profile input is excluded from request logs and session export. Browser state contains only the proposed public name and uploaded image data.

`ByobIdentityService.profile` checks current project ownership, the ready BYOB record, reserved application exclusion and the supplied generation. An absent optional provider adapter returns `unsupported` after authorization. Only the trusted approved runner composition attaches `createDiscordProfileUpdater`. It consumes a synthetic or vault-scoped credential callback; no credential is returned over HTTP, tools or Unix IPC. The updater refreshes Discord application, bot user and current human/team ownership using the existing canonical verifier, checks the current lease immediately before a single fixed `PATCH /users/@me`, and checks again after asynchronous work. Fenced generations cannot refresh branding. Current ownership/token revocation uses the existing compare-and-fence service hook; stale reports preserve replacements.

The canonical `DiscordIdentitySchema`, `IdentityScope`, `IdentityLease` and public projection stay unchanged. No deployment, approval record, credential, grant or live profile is modified by this local implementation.

## Bounds and outcomes

Uploads accept PNG, JPEG and GIF data URIs only, with canonical base64, matching structural signatures, positive dimensions up to 4096 by 4096 and decoded size up to **256 KiB**. These are Camel product limits, not a claim about Discord's upload maximum. Images are structurally inspected without host decoding/decompression; Discord performs final validation. Remote URLs, SVG, file paths, MIME deception and oversized requests are rejected. The profile HTTP/Unix payload limit is **352 KiB** including encoding and JSON. Other Discord IPC methods retain **8192 bytes**, and normal runner control operations retain **32768 bytes**.

Names use Discord's documented 2–32 character range and documented prohibited strings; additional Discord restrictions return `invalid`. Only public brand fields from a verified response are retained. All provider diagnostics and response fields outside the result schema are removed.

The runner serializes profile work by application, rejects concurrent work rather than enqueueing it, and caps its cooldown map at 160 identities. Its operation deadline is five seconds. `429` cooldowns derive from fractional `retry_after`, `Retry-After` and reset-after values; response-driven cooldowns survive credential rotation within the runner process, and global profile cooldowns affect every profile identity. Malformed/unreasonable cooldowns fail closed for a one-hour recovery window. No fixed Discord name-change quota is invented. Cooldowns are process-local; other platform Discord clients retain their own limiter.

`updated`, `invalid`, `rate-limited`, `revoked`, `unsupported`, `changed`, `busy`, `unavailable` and `uncertain` are bounded sanitized results. Network/5xx/malformed responses after sending a PATCH are uncertain. The runner does not retry PATCH. The UI blocks replay after an uncertain result and asks the user to inspect Discord; check installation to refresh verified branding. Restart, transport loss or cancellation cannot prove a failed external mutation was unapplied.

## Local verification

`tests/byob-profile.test.ts` covers cross-owner/managed/unknown identities, stale generations, transfer/revocation, late effects, payload/image bounds, sanitized responses, fractional and malformed rate limits, concurrency, optional fallback, HTTP session/origin/CSRF and profile-only Unix limits. `tests/byob-profile-ui.test.ts` verifies explicit confirmation, upload rejection, generation/CSRF payload and fallback in a real browser with synthetic responses. These checks make no live Discord claims.

Official Discord documentation checked October 7, 2026:

- [Modify Current User and username restrictions](https://docs.discord.com/developers/resources/user#modify-current-user)
- [Image data](https://docs.discord.com/developers/reference#image-data)
- [Rate limits](https://docs.discord.com/developers/topics/rate-limits)
