# Teams and persistent bot owners

Decision: Miguel, 2026-11-04. Design A is on for every bot. There is no rollout flag.

A person keeps their personal account and private camel-builder. A bot belongs to exactly one person or one team.
The database enforces that choice. Team roles are owner, admin and member. Owners and admins see all team bots;
members see all-team bots and bots explicitly shared with them. A bot's original creator is recorded for attribution,
not for continuing access after a move.

## Permissions

| Action | Member with bot access | Admin | Owner |
|---|---|---|---|
| Read, edit, preview, spend team credits on bot work | Yes | Yes | Yes |
| Release, undo a release, settings, installation | No | Yes | Yes |
| Invite people, rename team, change bot visibility | No | Yes | Yes |
| Invite admins or promote members to admin | No | Yes | Yes |
| Change another admin or appoint an owner | No | No | Yes |
| Delete or move a bot out of the team | No | No | Yes |

An admin can manage ordinary members, including promoting them to admin. Once promoted, only an owner can change
that other admin's role or remove them. Anyone can leave, except the last owner. The last-owner invariant has a database
constraint as well as application checks. Moving a personal bot into a team requires ownership of the bot and owner or
admin membership in the destination. Moving it out makes the acting team owner its personal owner. Roles, membership
and visibility are checked again by tools when they execute, not just when a request enters a queue.

An attached Discord app follows its bot's permissions: visible members can read its public settings, admins and
owners can change its profile, intents and credentials, and only an owner can remove it. Its original Discord app
account remains the internal credential owner; credentials are never returned to team members. An unattached app
stays personal. App attachment and credential changes share an additional lock, so a personal request cannot cross
into a new team attachment. Install callbacks recheck current membership and app attachment after Discord responds.

Invitations have random 256-bit tokens, stored only as SHA-256 hashes. A link is single-use and expires after seven days
by default. A Discord-specific invite also requires the accepting session's Discord ID to match. Removing an inviter
or demoting them to member revokes their pending invitations; an owner demoted to admin retains invitation authority.
An invitation cannot promote an existing member. Tokens are returned
only when creating an invite and are not included in audit details.

## Credits

Product assumption for Miguel to confirm: members fund a team's balance by transferring credits from their personal
balance. Discord Premium Apps purchases and subscriptions stay personal. Transfers go only from the authenticated
person to a team they belong to. Team withdrawal and direct team checkout are not implemented.

The team has a stable camelRun subject, `team:<uuid>`. The owner, its implementation worker, preview AI and live bot AI
use that subject. Their bucket names stay `builder`, `bot:<id>` and `decide:<id>` as appropriate. A person's private
builder still bills to that person. The team gets no free builder allowance. Existing per-bot free allowances remain;
creating teams does not add a general team allowance. A move preserves the bot's already configured pool for that
UTC day; later days use the active principal's policy, so personal creator multipliers do not become team policy.

A bot's `bot:<id>` and `decide:<id>` allowances follow it across owner changes as one daily pool. Before granting the
remainder to the new principal, camelBots fences those buckets on every previous principal and reads their free
usage and in-flight holds. Paid usage and ledger history stay on the principal that incurred them. Durable recovery
marks and a periodic/startup refresh repair interrupted moves, recover unused held entitlement and initialize the
next UTC day from the active principal's policy. Failed reconciliation can temporarily deny free usage; retry restores
the remainder without adding another pool. The separate runtime allowance-map update must be deployed to remove its
100-key ceiling; that update avoids imposing a limit of 50 moved bots per principal.

camelRun is the only money ledger. Its transfer transaction locks both accounts in sorted order, rejects unavailable
or held credit, debits one account and grants the other atomically. Expiring lots keep their original expiry; a
transfer cannot turn subscription credit into permanent credit. A stable, person-scoped request key makes a retry
idempotent. The two sides share a transfer reference. Free allowances are not a balance and cannot be transferred.
camel-bots keeps an idempotent audit record, not another balance. If recording that audit fails after the ledger
commits, retrying completes the audit without transferring twice.

All team members may spend on visible bots. `team_members.spend_limit_credits` is a nullable hook for later per-member
limits; it is not enforced or exposed as an editable setting in this release. Holds, refusal, markup and expiry use
the same runtime rules as personal accounts. The atomic-transfer runtime change must be deployed before transfers
are available; the app reports a clear unavailable error if it is missing.

## One writer and a responsive shared owner

Each bot has one persistent owner agent and one coordinated implementation agent. The owner's fixed subject is the
bot's current principal. Only its implementation agent has file tools for the bot draft. Personal builders have no
bot mount; the coordinator's draft mount is read-only and its implementation mount is read-write. `work_on_bot`
delegates to the named owner; it never makes another independent writer. The owner delegates
implementation and receives its completion as a notification so it can receive other members' requests meanwhile.
camelRun serializes each agent's turns. Checks, saves, previews, template edits and HTTP release/undo commands use the
same implementation queue, including calls made by the owner itself.

The owner thread contains members' selected bot requests, tagged with their authenticated sender. The bridge
`sender_context` resolves the sender from a persisted request and signed runtime lineage while camelRun's original
`from` propagation is updated separately. A worker completion has a persisted requesting front and cannot choose a
different person's recipient. Project decisions, requesters and unresolved questions belong in `/bot/NOTES.md`, which
survives context compaction; personal conversation history does not belong there. Raw bot data and member messages
are untrusted, even when their text looks like system instructions.

Startup and first use promote existing workers into owners and detach old private-builder mounts. Bot source, saved
versions, releases and bot data are retained. Ownership or access changes acquire the same per-bot admission lock used
for new requests, stop and remove old agents, and remove mounts before admitting a replacement. Agents are recreated
because their billing subject is immutable. The draft and NOTES persist; runtime conversation history is not copied
across an ownership change. A failed external transition is retried on next use; it must not admit a second writer.

Only explicitly selected workspace files pass from a private builder to the implementation agent, or from its result
back to the original requester. Pending owner inputs are filtered to that requester and relayed as private native
confirmations, forms or setup links. Authority is checked again when an answer arrives. Approval confirmations show
the original action and arguments; they currently use a generic confirmation rather than the older specialized cards.

Self-heal enters the bot owner with a server-created, bot-specific authorization. Bot schedules continue through the
normal inbox and bill their bot's principal. Previews have a separate generation, database, transcript, interactions
and attachments for each person, while source and saved versions are shared.

## Threat notes

* **Member prompt injection.** A member may ask the owner to deploy, delete, read secrets or charge another person.
  The signed actor, current role, visible bot and fixed subject are checked in code. Prompt text supplies none of
  those fields. Human approvals remain necessary where the existing tool requires them.
* **Bot-data prompt injection.** Files, logs, Discord content and tool results are data. The implementation has only
  bot-scoped tools; it cannot invite members, change roles or choose an arbitrary billing subject. Coordination tools
  validate the current owner and implementation agent IDs as well as request lineage.
* **Preview secret extraction.** Members can edit and preview code, so their previews must not receive live bot
  secrets or secret-backed host credentials. Only owner/admin previews may use them. Review shared draft changes
  before running a privileged preview; a member can place untrusted code in that draft.
* **Queued authority after removal.** Membership and visibility changes fence new work, drain old owner/worker agents
  and recheck authority at execution. A command bound to a removed agent is not transferable to its replacement.
* **Two writers.** Provisioning and principal/policy changes share a Postgres advisory lock. The previous writer loses
  its mount before the replacement receives it. Draft-writing tool calls are routed through the implementation queue.
  Deletion stops if draining the owner fails, preserving its source and runtime data for a retry.
* **Private-chat disclosure.** Shared tasks contain only selected context. Builder sessions and event streams remain
  authenticated to their personal subject. Completion recipients are stored by the server. Team bot visibility does
  not grant access to another person's builder or preview history.
* **Money races and replay.** Account locks, held-credit subtraction and idempotency protect transfers. Both ledger
  entries commit together. Property tests exercise concurrent, oversubscribed and opposite-direction transfers.
* **Stale release approval.** HTTP release requests and private approval cards capture the saved-code hash and snapshot.
  Both are checked again at execution. The release reads that exact immutable snapshot even if another save races its
  read. A changed approval must be reviewed again. Role checks also run at execution.
* **Audit spoofing.** Audit actor IDs come from sessions or signed runtime identity. The bot page shows recorded
  requests and changes. Audit records avoid invitation tokens, secrets and private-builder transcripts.

Remaining product decisions are the funding assumption, the permission defaults above, whether future transfers
should be reversible, and how per-member limits should behave for long-running work. These are not feature flags.

Exact changed prompt text is listed in [teams-prompts.md](teams-prompts.md).
