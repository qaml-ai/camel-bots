/** Whether a server's owner is neither the bot's owner nor an editor. Arguments are SQL expressions, never user input. */
export const strangerOwnerSql = (bot: string, owner: string, guildOwner: string) => `not (coalesce(${guildOwner} = ${owner}, false)
    or exists(select 1 from bot_collaborators c where c.bot = ${bot} and c.person = ${guildOwner}))`;
