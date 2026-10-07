# Historical existing-release slash proposal (superseded)

This proposal is retained as incident history and must not be used as the production activation plan. Miguel rejected the hash-root command UX and the finite prototype installation lease. The finished release must use the reviewed friendly alias and durable, revocable installation authorization. Fresh initial human OAuth proof remains short-lived; it does not set the ongoing service lifetime. The friendly slash slice's current deployment bundle replaces the execution steps below.

This is a reviewable proposal, not an executed change. Read-only production evidence at **2026-10-07 21:10:40 UTC** establishes that the bot is running and its immutable release defines `roll`, `stats`, and `top`; registration is disabled, no usable capability binding exists, and no command ownership record exists. This is a registration gap, not evidence of propagation delay.

The existing production implementation can register one grouped guild root. Its exact root is **`camel-1e9c8c77fb4a4ccdc94b`**, so the commands will be `/camel-1e9c8c77fb4a4ccdc94b roll`, `stats`, and `top`. A friendly alias such as `/helper roll` requires the separately tested routing update; it is not supported by the current installed production code. Private BYOB top-level commands likewise require that update and an owned private identity. The immediate proposal below needs no new source release, model run, BYOB key, privileged intent or IAM grant.

## Frozen target and effects

- Host: account `904534089871`, `us-west-2`, EC2 `i-01bf07f861f4983e9`, site `https://bots.camelai.com`.
- Existing application/bot: `1556800379226951682`; managed identity `4e38e114-e6af-4815-9a2d-246a8d95f969`, generation `1`, subject to fresh equality checks.
- Project: `45f97fa6-d2e5-41b4-a4ea-b2d278e2ea3e`; active version `6a88f2b6-ed82-4400-8a69-a4d5e8940a14`; exact active source hash `702f91f9895584114bca8f801d47c0d79005395dc6498aa17949450e984d0d5c`.
- Proposed existing test guild/channel: Camel Bots Test `1556799757756661770`, channel `1556799758314635327`. These are historical approved test identifiers; the executor must freshly verify they still match this project's hosting enrollment and signed-in user's authority before any binding or Discord effect.
- Configuration: atomically change only `commands:false → true` and `commandRegistrationApproved:false → true` in `/etc/camel-bots/discord-platform-approval.json`, retaining all other configuration, identity/generation/image and credentials. Restart only the existing web/runner as required to load the reviewed configuration, through a clean-stop/ownership/health procedure. No source/runtime-image or application-data migration.

The two flags enable the product's existing command capability; they are not a project-specific allowlist. Existing owner/project, fresh human proof, installation, binding, release and owned-command checks remain. The proposed executor is scoped to the one project/guild/root above and performs no other registrations. If a temporary project-only configuration policy is required, that needs a separate code change rather than pretending these global flags provide it.

## Bounded execution after approval

1. Capture exact nonsecret configuration checksum and current active source/version; preserve a private configuration rollback copy. Check clean services, active image, no maintenance/restore/pending operations, matching application/generation and existing enrollment. Abort on drift. No credential values are read or transferred.
2. Apply the two-field configuration change and cleanly reload services. Verify site/unauthenticated API health and the same active bot/source. Failure restores only the prior configuration after clean shutdown; tenant data is retained.
3. Miguel's existing signed-in session selects the platform identity and obtains a fresh guild/channel authorization for the frozen test target. A new Discord consent screen requires Miguel's own action; no agent approves it. Record the returned fresh binding ID and expiry. No model run or source change is needed.
4. Request `/api/bots/{projectId}/discord-commands/plan` with that binding. This writes a bounded local plan, so it is an explicitly approved planning operation, not a read-only probe. Freeze its digest; require the exact root, source hash, application/generation, test guild and command set `roll`, `stats`, `top`. The digest cannot be honestly supplied before this binding/plan exists. Abort rather than substitute an invented value or silently accept changed source.
5. Confirm that exact digest using `/discord-commands/register` with `{bindingId,digest,confirm:true}`. Fetch-before-upsert and owned-ID checks must refuse any foreign root/ID. Create/edit only this one guild root with its three manifest subcommands; no global/bulk/unrelated command deletion or registration, no automatic uncertain-effect retry. Persist returned owned ID and registered receipt.
6. Check the owned registry and matching active release. Optional actual Discord execution is a separately visible, bounded test of only these commands in the named test channel; it uses no paid coding inference. Capture native state and sanitized command results. Stop on uncertainty or permission errors.

Rolling the configuration flags back stops new platform command operations but does **not** delete a created Discord command. Remote cleanup, if desired, must be explicitly scoped to the newly recorded owned guild command ID; it must never delete by name alone. Do not replay a timed-out create or remove the ownership receipt.

Source evidence: `task-9/slash-command-metadata/snapshot.json`; historical configuration and test IDs: `2026-10-05/task-8/persistent-service/discord-platform-config-review.json` and `live-smoke-browser-handoff.json`. No production mutation has been performed by the integration task.
