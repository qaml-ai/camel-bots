# Local UI validation

- Base: `b2975fb` (equivalent to publish command adapter `5cd8b3e`, following
  integration wiring `d7d8f96` and fixture copy `89fd976`).
- `npm run lint`: passed.
- `npm run build`: TypeScript and Vite passed.
- `CAPTURE_UI_EVIDENCE=true node --import tsx --test tests/ui.e2e.ts`:
  14 passed, zero failed/cancelled/skipped. Screenshots regenerated and reviewed.
- Mounted Discord platform browser regression after Details navigation update:
  1 passed (`--test-name-pattern='real mounted main UI'`).
- Explicit draft consent/current-release/command-readiness unit regressions:
  3 passed. Redirect handoff unit coverage also passed in the full attempt.
- Full `npm run check` attempt: 357 passed, one Linux-only skip, one mounted
  browser timeout at its obsolete direct Discord setup locator. The two
  navigation steps were corrected and the affected browser test passed as above.
  This attempt stopped before its later lint/build/browser stages; those stages
  subsequently passed separately. The integration owner will run the final
  combined exact-HEAD check serially.

Reviewer regressions verify no-live/offline/hold-off draft wording, delayed
connection responses after edits and project switches, and creation committed
before a lost response. Creation retries use the same key/body and leave one
project; setup cannot resume stale paid consent.

All screenshots show local fixture behavior, with simulated hosting clearly
labelled. Tests use synthetic providers and restricted native workers. No paid
model, cloud deployment, production mutation, or real Discord action occurred.
