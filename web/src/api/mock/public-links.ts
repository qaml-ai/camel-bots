import type { Api } from "../contract";
import { ApiError, type PublicLink, type PublicServer } from "../types";

/**
 * Links anyone can post (src/api/public-links.ts), kept in this tab. A released bot on Camel's app can turn its link
 * on; `?mockPublic=<bot name>` starts that bot with its link on and `mockPublicServers` other servers (default 3; 120
 * shows paging and search). `?mockPublicWhy=needs_server_storage` (or name_reserved) refuses to turn one on, as the
 * server does. The public page (`/b/<code>`) finds a bot by its code: `/b/demo` is mochi's in mock mode.
 * `?mockPublicCommands=<n>` gives the page n made-up commands ("/mochi cmd1" …, an emoji in each description) instead
 * of its four.
 */
type MockBot = { id: string; name: string; avatarEmoji: string; avatarColor?: string | null; picture?: string | null; app: unknown; releasedVersion: number | null };
interface MockLink { code: string; on: boolean; removed: Set<string>; servers: PublicServer[] }

const NAMES = ["Cozy Corner", "Pixel Pals", "The Study Hall", "Night Owls", "Anime Club", "Minecraft Builders", "Lo-fi Lounge", "Speedrun HQ", "Art Dump", "Chess Nerds"];
const PEOPLE = ["kit_rolls", "leo_builds", "mia_draws", "nova", "jay", "sunny_d"];
const links = new Map<string, MockLink>();
let made = 0;

function serversFor(count: number): PublicServer[] {
  return Array.from({ length: count }, (_, index) => ({
    guildId: String(900000000000000000n + BigInt(index)),
    name: index < NAMES.length ? NAMES[index]! : `${NAMES[index % NAMES.length]} ${Math.floor(index / NAMES.length) + 1}`,
    iconUrl: null,
    members: [1240, 86, 12, 430, 3100, 57, 19, 760, 240, 33][index % 10]!,
    addedBy: { name: PEOPLE[index % PEOPLE.length]! },
    addedAt: new Date(Date.now() - (index * 7 + 2) * 3_600_000).toISOString(),
    people7d: [38, 4, 0, 17, 92, 2, 1, 25, 9, 0][index % 10]!,
  }));
}

export function mockPublicLinks(latency: () => Promise<unknown>, bots: () => MockBot[], search: string): Pick<Api, "publicLink" | "setPublicLink" | "newPublicLinkCode" | "publicServers" | "removePublicServer" | "publicBot" | "reportPublicBot"> {
  const params = new URLSearchParams(search);
  const why = params.get("mockPublicWhy") as PublicLink["why"] | null;
  const available = params.get("mockPublicAvailable") !== "false";
  const startOn = params.get("mockPublic");
  const startServers = Number(params.get("mockPublicServers") ?? 3);
  const madeUp = params.has("mockPublicCommands") ? Number(params.get("mockPublicCommands")) : null;
  const find = (id: string) => {
    const bot = bots().find((entry) => entry.id === id);
    if (!bot) throw new ApiError(404, "not_found", "No such bot");
    return bot;
  };
  const linkOf = (bot: MockBot) => {
    let link = links.get(bot.id);
    if (!link && startOn && (startOn === bot.name || startOn === bot.id)) {
      link = { code: bot.name === "mochi" ? "demo" : `k3j9x${(made++).toString(36)}qz2m`, on: true, removed: new Set(), servers: serversFor(startServers) };
      links.set(bot.id, link);
    }
    return link;
  };
  const refusal = (bot: MockBot): PublicLink["why"] | undefined =>
    bot.app ? "own_app" : bot.releasedVersion === null ? "not_live" : why ?? undefined;
  const view = (bot: MockBot): PublicLink => {
    const link = linkOf(bot);
    const servers = link ? link.servers.filter((server) => !link.removed.has(server.guildId)).length : 0;
    if (link?.on) return { on: true, url: `${window.location.origin}/b/${link.code}`, canTurnOn: true, servers, available };
    const no = refusal(bot);
    return no ? { on: false, url: null, canTurnOn: false, why: no, servers, available } : { on: false, url: null, canTurnOn: true, servers, available };
  };
  const words: Record<NonNullable<PublicLink["why"]>, (name: string) => string> = {
    not_live: (name) => `Publish ${name} first. People add the version that's live.`,
    own_app: (name) => `${name} has its own app, so use that app's link.`,
    needs_server_storage: (name) => `Each server needs its own data first. Ask camel-builder to give ${name} per-server storage.`,
    name_reserved: () => "Pick a name that isn't another bot's or Discord's first.",
    team_blocked: (name) => `The camelBots team turned off ${name}'s link. Ask in the camelAI server if you think that's wrong.`,
  };
  return {
    async publicLink(id) {
      await latency();
      return view(find(id));
    },
    async setPublicLink(id, on, options = {}) {
      await latency();
      const bot = find(id);
      const link = linkOf(bot);
      if (on) {
        if (!available) throw new ApiError(404, "public_links_off", "Public links are off.");
        const no = refusal(bot);
        if (no) throw new ApiError(409, no, words[no](bot.name));
        if (link) link.on = true;
        else links.set(bot.id, { code: `k3j9x${(made++).toString(36)}qz2m`, on: true, removed: new Set(), servers: [] });
      } else if (link) {
        link.on = false;
        if (options.remove) link.servers = [];
      }
      return view(bot);
    },
    async newPublicLinkCode(id) {
      if (!available) throw new ApiError(404, "public_links_off", "Public links are off.");
      await latency();
      const bot = find(id);
      const link = linkOf(bot);
      if (link) link.code = `n${(made++).toString(36)}w8x2pq7`;
      return view(bot);
    },
    async publicServers(id, options = {}) {
      await latency();
      const link = linkOf(find(id));
      const all = (link?.servers ?? []).filter((server) => !link!.removed.has(server.guildId))
        .filter((server) => !options.q || (server.name ?? "").toLowerCase().includes(options.q.toLowerCase()));
      const start = Number(options.cursor ?? 0);
      return { servers: all.slice(start, start + 50), next: start + 50 < all.length ? String(start + 50) : null };
    },
    async removePublicServer(id, guildId) {
      await latency();
      linkOf(find(id))?.removed.add(guildId);
    },
    async publicBot(code) {
      await latency();
      const bot = code === "demo" ? bots().find((entry) => entry.name === "mochi") : bots().find((entry) => links.get(entry.id)?.code === code && links.get(entry.id)?.on);
      if (!bot || (code !== "demo" && !links.get(bot.id)?.on)) throw new ApiError(404, "link_off", "This link doesn't work anymore.");
      return {
        code,
        addUrl: `/b/${encodeURIComponent(code)}/add?t=mock-page`,
        bot: {
          name: bot.name, avatarEmoji: bot.avatarEmoji, avatarColor: bot.avatarColor ?? null, picture: bot.picture ?? null,
          about: "Rolls dice, flips coins and keeps score for your game nights. Ask it for a random pick when nobody can decide.",
          commands: madeUp !== null
            ? Array.from({ length: madeUp }, (_, index) => ({ name: `/${bot.name} cmd${index + 1}`, description: `Made-up command ${index + 1}, to try paging 🎲` }))
            : [
              { name: `/${bot.name} roll`, description: "Roll dice, like 2d6" },
              { name: `/${bot.name} flip`, description: "Flip a coin" },
              { name: `/${bot.name} pick`, description: "Pick one of your choices at random" },
              { name: `/${bot.name} score`, description: "Show the scoreboard" },
            ],
          asks: params.get("mockPublicAsks") === "none" ? [] : ["messages", "history"],
        },
      };
    },
    async reportPublicBot() {
      await latency();
    },
  };
}

/** Forget every link, for tests. */
export const resetMockPublicLinks = () => {
  links.clear();
  made = 0;
};
