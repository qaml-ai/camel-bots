import type { Bots } from "../api/bots.ts";
import { ApiError, notFound } from "../api/http.ts";
import type { Db } from "../db.ts";
import { maskSecrets } from "../shared/secrets.ts";
import { opsEvent } from "./events.ts";
import * as Q from "./queries.ts";

/**
 * Reading any bot's code, for the team (docs/operations/observability.md): the operator API's `code` and /ops/mcp's
 * `bot_code`, and no other route. Its files as the owner's API reads them (`Bots`), for the live version, a released
 * one or the saved code; never the bot's data, its secrets (sealed in bot_secrets, and never in its files) or any
 * chat. A key its owner wrote into a file comes back as `[hidden: <kind>]`, as in a message to camel-builder. Every
 * read that answers is recorded (ops_events `ops_code_read`) and logged before it is answered, without the content.
 */
export type BotFiles = Pick<Bots, "files" | "readFile" | "versionFiles" | "readVersionFile">;

/** The most of one file a read answers: past it the file is cut and says so, `truncated` and its `size`. */
export const CODE_MAX_BYTES = 128 * 1024;

export interface BotCodeRead {
  /** The bot's id or name. */
  bot: string;
  /** A released version; the live one when neither this nor `saved` is given. */
  version?: number;
  saved?: boolean;
  /** One file; all of them, as paths and sizes, without it. */
  path?: string;
  /** Who is reading: an OPS_MCP_USERS id, or the name scripts/ops.ts gives on the shared operator token. */
  by: string;
  via: "operator" | "mcp";
  node?: string | null;
}

export async function readBotCode(db: Db, files: BotFiles, read: BotCodeRead) {
  const ids = await Q.findBots(db, read.bot);
  if (!ids.length) throw notFound(`No bot ${read.bot}`);
  if (ids.length > 1) throw new ApiError(409, "ambiguous", `${ids.length} bots are named ${read.bot}: ask by id (${ids.join(", ")})`);
  const [bot] = ids as [string];
  if (read.saved && read.version !== undefined) throw new ApiError(400, "bad_request", "The saved code or a version, not both");
  const { rows: [row] } = await db.query("select d.name, r.version as live from discord_bots d left join bot_releases r using (bot) where d.bot = $1", [bot]);
  const version: number | null = read.saved ? null : read.version ?? row.live ?? null;
  if (!read.saved && version === null) throw new ApiError(404, "not_released", `${row.name} has no live version: ask for its saved code`);
  const about = { bot, name: row.name as string, saved: read.saved === true, version };
  let answer: Record<string, unknown>;
  if (read.path === undefined) {
    answer = { ...about, files: version === null ? await files.files(bot) : await files.versionFiles(bot, version) };
  } else {
    const { content } = version === null ? await files.readFile(bot, read.path) : await files.readVersionFile(bot, version, read.path);
    const { text, hidden } = maskSecrets(content);
    const bytes = Buffer.from(text);
    const truncated = bytes.length > CODE_MAX_BYTES;
    // Cut on a character: a partial one at the end decodes to U+FFFD, which is taken off.
    answer = { ...about, path: read.path, size: Buffer.byteLength(content), content: truncated ? bytes.subarray(0, CODE_MAX_BYTES).toString().replace(/�+$/, "") : text, truncated, hidden };
  }
  const record = { by: read.by, via: read.via, saved: about.saved, version, path: read.path ?? null };
  console.log(JSON.stringify({ type: "ops_code_read", bot, ...record }));
  await opsEvent(db, "ops_code_read", bot, record, read.node ?? null);
  return answer;
}
