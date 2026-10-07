# Local routing and event verification

Date: 2026-10-07. Confirmed base: `8136e0d3b367819926a8b8d1a8997f54c4ae2841`. Branch: `routing-events-local`. Isolated worktree: `task-10/camel-bots-routing`.

`npm run check` completed successfully on the final implementation:

- `npm test`: 279 tests, 278 passed, zero failures, one skip. The skipped case is native Linux runsc filesystem/network/cgroup physical checks; this host is macOS.
- `npm run lint`: all matched files satisfy Prettier; shell syntax check passed.
- `npm run build`: TypeScript and Vite passed.
- `tests/ui.e2e.ts`: all five headless browser end-to-end tests passed.

The added `tests/discord-events.test.ts` cases verify alias/proof persistence and guild collisions, cross-tenant denial, privilege approval vs actual connected intents, opt-in fanout and ambiguous-route rejection, private DM isolation and recipient verification, button user/channel/release/expiry fencing, occurrence IDs and dedup across restart, owned top-level command receipts and partial failures, SDK event projections without interaction tokens, graceful task settlement, restricted native Worker button validation, and virtual-root/top-level command collisions. The added event settings browser test verifies all five controls, approval reasons, alias validation and defaults at a 390-pixel viewport.

The previous mention/command routing tests, release/deletion/rotation fences, exact ownership/CSRF routes, response limits, uncertain send suppression and persistent receipt tests all passed within the full suite. A targeted security/Gateway run also passed all 29 cases before the final collision regression was added; the final full check includes that regression.

Testing used synthetic Discord transports and restricted native Worker execution. No live Discord command registration, posts, privileged toggles, push, deploy, grants, cloud mutations or production credential reads occurred. The original shared checkout remains at `827548326a70ff69bc38079d9324571d916eecb2` with its existing eight untracked evidence files unchanged.

The integration owner retains mounting the independent UI component and updating the shared builder authoring instructions. See [event stages and exact integration requirements](../discord-events.md). Linux gVisor and live-provider validation remain separate approved work.
