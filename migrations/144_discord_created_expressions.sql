-- discord_created gains kinds 'emoji', 'sticker' and 'event': the emojis, stickers and scheduled events a bot made
-- (ctx.discord.createEmoji, createSticker, createScheduledEvent; src/discord/host.ts), which it may change and delete
-- without the opt-in that reaches anyone's, and whose deletes the moderation breaker doesn't count.
alter table discord_created drop constraint discord_created_kind_check;
alter table discord_created add constraint discord_created_kind_check check (kind in ('channel', 'thread', 'role', 'emoji', 'sticker', 'event'));
