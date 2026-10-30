# Template specs

One spec per template, written before its code: `docs/templates/<id>.md`. A spec says what the best version of that
kind of bot does for a typical server, and why. The module under `templates/lib/<id>/` is built and judged against it.
How modules are put together is in [templates/README.md](../../templates/README.md). How they meet each other (bus
events, registry reads, command names, catalog order, agents, shared settings, default permissions, who owns what) is
in [seams.md](seams.md): one place, which every spec follows.

The bar: better than what most people could build themselves, and for a typical server as good as the bots they
already know, while staying code camel-builder can read and change. The more popular the kind of bot, the more of it
the template covers.

## Sections

1. **Who it's for.** What people build with camelBots in this category (counts from production), the jobs it does
   for a server, and who touches it: the owner, staff, members.
2. **What's out there.** How the most-used bots of this kind and Discord's own features handle it: defaults, setup,
   what admins like, what they complain about. Ideas, not copies: no other bot's names, text or look.
3. **Principles.** The few decisions that make this one better (for example: rules in plain words that the AI checks,
   an undo for everything the bot does by itself).
4. **Out of the box.** What happens the moment it's added with no setup, and the setup flow after. Defaults should be
   good enough that most servers never change them.
5. **Members' side and staff's side.** Every message, panel, button and form, with its exact words. Plain words, no
   jargon, separate sentences rather than colon joins. Who may press what, and how that is checked (buttons have no
   `requires`).
6. **Settings.** Each one, its default and why. What a server changes in `/settings` and what camel-builder changes in
   code.
7. **Data.** Tables, keys (per server), what is kept and for how long (anything holding people's messages expires).
8. **Using the platform well.** Where `ctx.decide`, agents, layouts, forms, core's timers, queue and `post()` fit.
   Cost per day for a 100-, 5,000- and 50,000-member server, and what happens when the AI budget runs out. The cheap
   path for every message.
9. **Changes people will ask for.** The ten likeliest requests to camel-builder and where each one is made.
10. **Edge cases and abuse.** Missing permissions, role order, deleted channels, DMs closed, raids, many servers,
    rate limits, wrong calls by the bot and how staff fix them.
11. **Platform gaps.** Anything the design wants that camel-bots can't do yet, with the workaround used. Never assume
    a mechanic exists: check src/runtime/bot-sdk.d.ts.
12. **Out of scope.** What it deliberately leaves out, and why.
13. **Acceptance scenarios.** Given / when / then, concrete enough to become tests and builder-eval tasks.
14. **Scope.** What v1 must have; what can come later.
