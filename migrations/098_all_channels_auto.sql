-- Every channel picked by the install, not by the owner: a voice bot whose code read no channel's messages went into
-- every channel of the server at once (src/shared/next-steps.ts). Until its owner picks channels (or All channels), it
-- gets no message, reaction, edit or delete events there, so a later version with those handlers doesn't start
-- reading every channel unnoticed (src/discord/directory.ts `hears`).
alter table discord_bindings add column all_auto boolean not null default false;
