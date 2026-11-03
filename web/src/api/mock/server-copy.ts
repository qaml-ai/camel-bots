import { ApiError, type CopyChoice, type PreviewServer } from "../types";
import { appInServer } from "./apps";
import { BOOK_CLUB, camelIn, GUILDS, save, type MockBot, type MockState } from "./db";

/**
 * Which server a bot's test channel copies, as the server works it out (docs/test-server-copy.md): the person's pick,
 * while the bot's app is there; else the one server the bot is in; else, for a bot in none, the one server their other
 * bots on camelBot are in; else the made-up server. Nothing is really copied here: the mock's test channel stays as is.
 */

/** Whether the bot's app is in a server: camelBot, or its own app. */
const appIn = (state: MockState, entry: MockBot, guild: string) => (entry.bot.app ? appInServer(entry.bot.app.id, guild) : camelIn(state, guild));
const serverOf = (guild: string) => {
  const found = GUILDS.find((candidate) => candidate.id === guild);
  return { name: found?.name ?? (guild === BOOK_CLUB.id ? BOOK_CLUB.name : "a server"), iconUrl: found?.iconUrl ?? null };
};
const guildsOf = (entries: MockBot[]) => [...new Set(entries.flatMap((entry) => entry.bot.bindings.map((binding) => binding.guildId)))];

function source(state: MockState, entry: MockBot): Pick<PreviewServer, "copying" | "problem" | "tried" | "madeUpChosen"> {
  const picked = state.copies?.[entry.bot.id];
  const copy = (guild: string, chosen: boolean) => ({ copying: { guild, ...serverOf(guild), chosen }, madeUpChosen: false });
  if (picked === null) return { copying: null, madeUpChosen: true };
  if (picked !== undefined) {
    if (appIn(state, entry, picked)) return copy(picked, true);
    const app = entry.bot.app?.name ?? "camelBot", name = serverOf(picked).name;
    return { copying: null, madeUpChosen: false, problem: `${app} isn't in ${name} anymore`, tried: { name, app, gone: true } };
  }
  const own = guildsOf([entry]).filter((guild) => appIn(state, entry, guild));
  if (own.length === 1) return copy(own[0], false);
  if (!entry.bot.bindings.length && !entry.bot.app) {
    const others = guildsOf(state.bots.filter((other) => other !== entry && !other.bot.app)).filter((guild) => camelIn(state, guild));
    if (others.length === 1) return copy(others[0], false);
  }
  return { copying: null, madeUpChosen: false };
}

/** Discord's screen that adds the bot's app to a server: the pretend one, in a tab of its own. */
const addUrl = (entry: MockBot, guild: string) =>
  entry.bot.app
    ? `/mock-discord/app-install?app=${encodeURIComponent(entry.bot.app.id)}&name=${encodeURIComponent(entry.bot.app.name)}&guildId=${guild}`
    : `/mock-discord/camel-install?guildId=${guild}`;

/** The servers Rowan manages, each ready when the bot's app is there. */
function choices(state: MockState, entry: MockBot): CopyChoice[] {
  return GUILDS.filter((guild) => guild.canManage).map((guild) => {
    const ready = appIn(state, entry, guild.id);
    return { guild: guild.id, name: guild.name, iconUrl: guild.iconUrl ?? null, ready, ...(ready ? {} : { addUrl: addUrl(entry, guild.id) }) };
  });
}

export const mockServerCopy = {
  view: (state: MockState, entry: MockBot): PreviewServer => ({ ...source(state, entry), choices: choices(state, entry) }),
  /** PUT /api/bots/{id}/preview/server: a server they manage that the bot's app is in, or the made-up server (null). */
  choose(state: MockState, entry: MockBot, guild: string | null): PreviewServer {
    if (guild !== null) {
      if (!GUILDS.some((candidate) => candidate.id === guild && candidate.canManage)) throw new ApiError(403, "not_a_manager", "You need Manage Server or Administrator in that server");
      if (!appIn(state, entry, guild)) throw new ApiError(409, "not_added", `The bot's Discord app isn't in ${serverOf(guild).name} yet. Add it there first.`);
    }
    state.copies = { ...state.copies, [entry.bot.id]: guild };
    save(state);
    return mockServerCopy.view(state, entry);
  },
};
