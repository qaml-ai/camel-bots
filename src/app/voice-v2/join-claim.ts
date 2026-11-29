/** A gateway can still finish joining while its node holds a lease. c is the voice_calls row. */
export const staleVoiceJoin = `c.state = 'joining' and c.updated_at < now() - interval '1 minute'
  and not exists (select 1 from nodes n where n.node = c.node and n.expires_at > now())`;
