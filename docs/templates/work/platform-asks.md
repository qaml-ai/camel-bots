# Platform asks collected from the templates (propose as sessions after the templates PR)
1. Per-message allowed mentions (ping control): mentionRoles is bot-wide today, so every module's role mentions ping. (giveaways, all)
2. Persona (webhook) messages ping mentionable roles in multi-bot servers. (streams, all role pings)
3. ctx knows the bot's command prefix / own app vs shared (`/<bot> end` vs `/end`) so core.command can give the full command. (voice, giveaways)
4. AgentConfig limits.contextTokens; bot agents pass who asked (task_9cdd5b85 proposed earlier). (character, voice)
5. Voice tool calls carry call.user and call.channel; a tool can post in the call's channel. (voice)
6. error.code on errors thrown by send / Discord calls (modules match camel's words today). (character)
7. Nickname-only manifest opt-in (Manage Nicknames) instead of the whole moderation set. (roblox)
8. ctx.roblox.owns(user, gamePass|badge). (roblox, store)
9. Separate breaker kind for Roblox rank changes (shared with bans today). (roblox)
10. Inbound webhooks answer a GET challenge (WebSub) -> YouTube push. (streams)
11. A role's `mentionable` readable without `roles`. (giveaways, streams)
12. Per-server autoJoin; realtime model option (#15). (voice)
13. A list of the bot's servers (streams featured; welcome?). (streams)
14. DONE d1a09ae8 (founder approved 2026-10-29): scriptBytes 1 MB. TODO: seams.md line ~26 still says "needs ... raised ... lands with the templates PR" — reword after the spec editor finishes.
15. Agent and `ctx.decide` errors need a code for "today's budget is spent" apart from a turn's own 10-cent limit. Both are
    `budget` today, so the character matches the words "today's AI budget". (character)
16. `ctx.decide` needs its own small daily allowance (decision 14). Without it the crisis check fails with the agent's
    budget, and the character falls back to crisis words. (character)
17. Machine-readable error codes on every `ctx.decide` and `ctx.agent().send` failure. (character)
18. Core: `core.cooldownLeft(guild, user, name)`, a read-only check (tickets reads `core_cooldowns` itself); a retry for
    clicks that throw busy (only timers and jobs retry); a `card()` option to give one paragraph more room. (tickets)
19. Harness: `rig.click` with `files`, and a file stub for `host.fetch`. (tickets)
