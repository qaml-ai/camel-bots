import type { Db } from "../db.ts";

/** The web's Binding.other rule, also used by camel-builder. SQL expressions only, never user input. */
export const otherServerSql = (bot: string, guild: string) =>
  `exists (select 1 from bot_public_servers public_server where public_server.bot = ${bot} and public_server.guild = ${guild})`;

export async function isOtherServer(db: Db, bot: string, guild: string): Promise<boolean> {
  return !!(await db.query(`select 1 where ${otherServerSql("$1", "$2")}`, [bot, guild])).rowCount;
}
