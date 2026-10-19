-- Auto-join (src/app/voice.ts): a bot that talks joins the voice channel someone enters by itself (the manifest's
-- `autoJoin`). voice_auto_join_holds: where it doesn't, for a while: after someone used /leave or disconnected it, or
-- its join failed (no permission, no budget), so it doesn't come straight back or flicker in and out.

create table if not exists voice_auto_join_holds (
  bot text not null,
  guild text not null,
  until timestamptz not null,
  reason text not null,
  primary key (bot, guild)
);
