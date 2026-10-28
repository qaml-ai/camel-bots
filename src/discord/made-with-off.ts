/**
 * Which bots go without the made-with line (src/shared/made-with.ts), as both apps send their About me: paid credits
 * take it off (docs/paid-credits.md). src/app/made-with-off.ts keeps the tables (migrations/135) and decides; this is
 * what the Discord side reads, only while paid credits are on (ServerProfiles' and DiscordApps' `madeWithOff`).
 *
 * A bot goes without it while its owner has camelBot Plus (their wallet, as last read), or while it is switched off and
 * paid for through a time still to come. Renewals happen before that time (src/app/made-with-off.ts), so a bot doesn't
 * flicker back at a period's end; one that can't renew has `off` cleared then, and its servers and app are sent again.
 */

/** SQL for whether bot `bot` (an expression) of owner `owner` (an expression) goes without the line now. */
export const LINE_OFF_SQL = (bot: string, owner: string) =>
  `(exists (select 1 from made_with_owners mo where mo.owner = ${owner} and mo.plan)
    or exists (select 1 from made_with_off mw where mw.bot = ${bot} and mw.off and mw.paid_through > now()))`;
