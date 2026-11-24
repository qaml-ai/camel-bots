import { z } from "zod";
import { BOT_PAGE_PLACES, BOT_PAGE_PLACE_IDS, botPagePlaceOf } from "@shared/bot-page-places";
import { SAFETY_KINDS } from "@shared/safety-limits";

export const botSearch = z.object({
  open: z.enum(BOT_PAGE_PLACE_IDS).optional().catch(undefined),
  server: z.string().regex(/^\d{15,21}$/).optional().catch(undefined),
  stop: z.enum(SAFETY_KINDS).optional().catch(undefined),
  setup: z.enum(["discord"]).optional().catch(undefined),
  /** Back from installing the app in a server (`installed=1&guildId=…`): "Add to Discord" opens on it, to pick the channel. */
  installed: z.string().optional(),
  /** With `installed`: the server's system channel (Discord's token response), a channel to suggest. */
  suggest: z.string().optional(),
  /** Back from Discord's screen with the bot added to a channel (`added=1&guildId=…&channelId=…`): it says so. */
  added: z.string().optional(),
  guildId: z.string().optional(),
  channelId: z.string().optional(),
  /** Back from Discord's screen with the bot in every channel of that server (`added=1&guildId=…&allChannels=1`). */
  allChannels: z.string().optional(),
  installError: z.string().optional(),
  /** Open Add to Discord's picker (a bot whose own app picks here, sent from the chat or a DM). */
  pick: z.string().optional(),
  /** `token`: its app's token card open, ready for a new token (the offline notices' link, src/ops/owner-notices.ts). */
  fix: z.string().optional(),
  /** A secret camel-builder asked for (request_bot_secret's card: `tab=settings&secret=NAME`): Secrets opens on it. */
  secret: z.string().max(40).optional().catch(undefined),
  hosts: z.string().optional().catch(undefined),
  inBody: z.string().optional().catch(undefined),
  /**
   * The tab it opens on (none: Activity), as the create flow's "its look didn't save" notice opens Settings. "page" is
   * the Dashboard tab's old name, which links made then still use.
   */
  tab: z.enum(["activity", "versions", "dashboard", "page", "channels", "share", "settings", "editors"]).optional().catch(undefined),
  /**
   * Open the chat about it instead, with "@name <ask>" in the box for the person to finish (a hello's DM card: Ask
   * camel-builder, src/api/first-users.ts).
   */
  ask: z.string().max(300).optional().catch(undefined),
  /**
   * Back from Discord's screen, which published it and copied the test settings its link carried (a bot that needs no
   * channel, `added=1`): how many went live, or `failed`. Said once in a toast, then taken out of the address.
   */
  testSettings: z.string().max(10).optional().catch(undefined),
});

type BotSearch = z.infer<typeof botSearch>;

/** A plain tab link takes focus. Setup sheets, named secrets and other actions have their own focus. */
export function linkedPlaceOf(search: BotSearch, handled = false) {
  if (search.open) return search.open;
  if (handled || search.setup || search.secret || search.fix || search.pick || search.installed || search.added || search.installError || search.ask !== undefined) return;
  return botPagePlaceOf(search);
}

export function finishedPlaceSearch<T extends BotSearch>(search: T) {
  if (!search.open) return search;
  return { ...search, tab: BOT_PAGE_PLACES[search.open].tab, open: undefined, server: undefined, stop: undefined };
}
