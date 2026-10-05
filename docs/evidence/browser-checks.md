# Browser checks — 2026-10-05

In-app browser, local http://127.0.0.1:4310, desktop 1280px and mobile 390x844:

- Owner loopback login and persisted Mochi creation.
- Guided connector setup opened/dismissed without resetting project.
- Fixture prompt created source and transcript/tool entry.
- Simulated Discord mention returned custom reply and count 1; no real post.
- Checks returned three passing cases, including second-event count 2.
- Published immutable simulated version 1, stopped it, reopened persisted bot after reload.
- Mobile bot selector reopened Mochi; measured client/scroll width both 390px (no horizontal overflow).
- Mobile source showed persistent source; release redeploy showed code/data caveat; cancelled cleanly.
- Changed source to infinite loop; checks returned three timeout failures and publish control was disabled.
- Restored source; checks passed again and simulation replied.
- Final backend restart preserved the bot/project/test reports. Publishing unchanged source reused version 1, and status/log refresh showed the simulated running release.
- Desktop/Mobile/release screenshot evidence saved. Temporary viewport reset afterward.

HTTP integration tests separately cover authentication/ownership/CSRF, stale test invalidation, repeat deploy UUIDs, in-flight duplicate clicks, retries after errors, and failed-live-gate behavior. Browser UI never used Discord/Fly credentials.
