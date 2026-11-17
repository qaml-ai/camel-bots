# New bots use their owner's Discord application

New bots can be drafted and previewed before app setup. Publishing, adding a server or channel, and resuming a bot require its own connected Discord application. The website guides the owner through the Discord Developer Portal and secure token form. The builder uses `request_bot_token` with the bot, then `switch_app`; tokens never belong in chat.

The `app_bots.own_app_required` marker is set when the API creates a bot. It is persistent, not inferred from the current app or a released version. Bots created before this change keep their existing shared-app behavior. This rollout neither deletes nor moves existing bots, nor restores permissions Discord restricted on the shared app.

Removing a required bot's app pauses the bot before detaching it, preserving its saved code, versions and data. The owner connects a replacement app and explicitly resumes it. It cannot switch to the shared app, resume, publish or add channels without that replacement. Website sign-in continues using the separate sign-in-only application.

Verification: `tests/own-app-required.test.ts` and the new-bot lifecycle in `tests/api.test.ts`, plus the website's own-app creation tests. The long API lifecycle fixtures explicitly model legacy bots; do not remove the new-bot requirement just to make them pass.
