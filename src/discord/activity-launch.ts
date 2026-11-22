import type { Sql } from "../db.ts";
import type { Snowflake } from "../types.ts";
import { CommandType, MessageFlags, ResponseType, type RawInteraction } from "./api.ts";
import type { BotDirectory, BotProfile } from "./directory.ts";
import { NOT_OURS, activityPressId } from "./interactions.ts";
import type { DiscordRest } from "./rest.ts";
import { parseActivityButtonCustomId } from "./validate.ts";

const GONE = "This button isn't available here any more.";
const OFF = "This screen can't open in Discord yet.";
const json = (body: unknown) => new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
const ephemeral = (content: string) => json({ type: ResponseType.CHANNEL_MESSAGE_WITH_SOURCE, data: { content, flags: MessageFlags.EPHEMERAL } });

type OwnApp = { id: Snowflake; bot: BotProfile };

/** Record which bot and page the presser chose before Discord opens the Activity. */
export function createActivityLaunch(options: {
  db: Pick<Sql, "query">; rest: DiscordRest; directory: BotDirectory; sharedApp: Snowflake; publicUrl: string; intervalMs?: number;
}) {
  const { db, rest, directory, sharedApp } = options;
  let on: boolean | undefined;
  let reading: Promise<void> | undefined;
  let failedAt = -Infinity;
  let timer: NodeJS.Timeout | undefined;

  function refresh(): Promise<void> {
    return reading ??= rest.get<Array<{ type?: number }>>(`/applications/${sharedApp}/commands`).then(commands => {
      const next = (commands ?? []).some(command => command.type === CommandType.PRIMARY_ENTRY_POINT);
      if (next !== on) {
        on = next;
        console.log(JSON.stringify({ type: "activity_entry_point", on }));
      }
    }).catch(error => {
      failedAt = Date.now();
      console.error(JSON.stringify({ type: "activity_entry_point_failed", error: error instanceof Error ? error.message : String(error) }));
    }).finally(() => { reading = undefined; });
  }

  async function sharedOn(): Promise<boolean> {
    if (on === undefined) await refresh();
    return on ?? false;
  }

  /**
   * What's known now, for GET /api/me, which must never wait on Discord: false until a read has answered (this starts
   * one when none has, at most once a minute after a failed one, so page loads don't each ask Discord while it refuses).
   * A press still waits for the answer (`sharedOn`).
   */
  function sharedKnown(): boolean {
    if (on === undefined && Date.now() - failedAt >= 60_000) void refresh();
    return on ?? false;
  }

  async function press(interaction: RawInteraction, ownApp?: OwnApp): Promise<Response | null> {
    const id = activityPressId(interaction);
    if (!id) return null;
    const parsed = parseActivityButtonCustomId(id);
    if (!parsed) return ephemeral(GONE);
    const guild = interaction.guild_id;
    if (!guild) return ephemeral("This opens in a server.");

    const { bot, page } = parsed;
    const app = ownApp?.id ?? sharedApp;
    const user = (interaction.member?.user ?? interaction.user)?.id;
    if (ownApp) {
      if (bot !== ownApp.bot.id) return ephemeral(NOT_OURS);
      const { rows } = await db.query<{ entry_point_command: string | null }>("select entry_point_command from discord_apps where application_id = $1", [app]);
      if (rows[0]?.entry_point_command == null) {
        const editor = user && (await db.query(`
          select 1 from app_bots where bot = $1 and owner = $2
          union all select 1 from bot_collaborators where bot = $1 and person = $2 limit 1`, [bot, user])).rowCount;
        if (!editor) return ephemeral(OFF);
        const setup = new URL(`/bots/${bot}?tab=dashboard&setup=discord`, options.publicUrl);
        return ephemeral(`Turn on Activities for this bot's app first. [Set it up on camelBots](<${setup}>)`);
      }
    } else {
      if (!(await directory.guildBots(guild)).some(entry => entry.bot.id === bot)) return ephemeral(GONE);
      if (!await sharedOn()) return ephemeral(OFF);
    }

    const channel = interaction.channel_id ?? interaction.channel?.id;
    if (!channel || !user) return ephemeral(GONE);
    await db.query("insert into activity_launches (app, guild, channel, user_id, bot, page) values ($1, $2, $3, $4, $5, $6)", [app, guild, channel, user, bot, page]);
    console.log(JSON.stringify({ type: "activity_launch", app, bot, source: "button" }));
    return json({ type: ResponseType.LAUNCH_ACTIVITY });
  }

  return {
    shared: (interaction: RawInteraction) => press(interaction),
    own: (interaction: RawInteraction, app: OwnApp) => press(interaction, app),
    sharedOn,
    sharedKnown,
    refresh,
    start() {
      if (timer) return;
      void refresh();
      timer = setInterval(refresh, options.intervalMs ?? 10 * 60_000);
      timer.unref();
    },
    stop() {
      clearInterval(timer);
      timer = undefined;
    },
  };
}
