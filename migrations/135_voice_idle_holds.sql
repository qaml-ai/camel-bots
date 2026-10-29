-- Calls nobody used (src/app/voice.ts): camelRun ended a bot's call because nobody else was in the channel (`empty`) or
-- nobody spoke for 30 minutes (`idle`). Until a person comes into that voice channel, or a person's event asks (a
-- command, a message), the bot's code can't join it again: a schedule that rejoins every few minutes held one of the
-- few voice sessions camel has at once around the clock with nobody using it. A join that goes through clears it.

create table voice_idle_holds (
  bot text not null,
  guild text not null,
  channel text not null,
  reason text not null,
  at timestamptz not null default now(),
  primary key (bot, guild)
);
create index voice_idle_holds_channel on voice_idle_holds (guild, channel);
