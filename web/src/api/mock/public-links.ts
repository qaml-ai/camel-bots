import type { Api } from "../contract";
import { ApiError, type Bot, type PublicDashboard, type PublicLink, type PublicServer, type PublicTextKind } from "../types";
import { legalFacts, legalTextUpdatedAt, normalizePublicText, PUBLIC_TEXT_MAX, publicTextChars } from "@shared/bot-legal";
import { mockPages, mockPagesReady } from "./pages";

/**
 * Links anyone can post (src/api/public-links.ts), kept in this tab. A released bot on Camel's app can turn its link
 * on; `?mockPublic=<bot name>` starts that bot with its link on and `mockPublicServers` other servers (default 3; 120
 * shows paging and search). `?mockPublicWhy=needs_server_storage` (or name_reserved) refuses to turn one on, as the
 * server does. The public page (`/b/<code>`) finds a bot by its code: `/b/demo` is mochi's in mock mode.
 * `?mockPublicCommands=<n>` gives the page n made-up commands ("/mochi cmd1" …, an emoji in each description) instead
 * of its four. A released bot on its own app has its page from the start (in `?mock=apps`, juniper's is /b/k3j9x0qz2m).
 * `?mockPublicTexts=edited`: every bot's Terms of Service and Privacy Policy start as its owner wrote them (made-up
 * texts with headings, lists, an address, a web address and an email address; the Terms in Markdown, as an AI chat
 * writes it), not the ready-made ones.
 *
 * Its dashboard (`/b/<code>/dashboard`), signed in: `?mockPublicViewer=` says who is looking. `member` (the default):
 * a plain member of Dice Goblins. `admin`: Dice Goblins' manager. `two`: a member of Cozy Corner and Dice Goblins'
 * manager. `other-member`: a plain member of Cozy Corner, a server that added it through its link (a member page, no bot id). `other-admin`: Dice Goblins' manager, where the bot runs on its own app with one database and the server isn't its maker's: only the generated Settings page, and every data and method call refused (403). `none`: in no server with it. `owner`: its owner (sent to their own dashboard). `fail`: Discord doesn't
 * answer (503). `refused`: Discord refuses their sign-in (401); `password`: an account without Discord (403
 * discord_required). `?mockPublicPages=off`: pages are off, so the About page has no line about a dashboard and the
 * dashboard says it has nothing. The pages there are the bot's own (mock/pages.ts), asked for by the code.
 */
type MockBot = Pick<Bot, "id" | "name" | "avatarEmoji" | "app" | "releasedVersion" | "sharing"> & { avatarColor?: string | null; picture?: string | null };
interface MockLink { code: string; on: boolean; removed: Set<string>; servers: PublicServer[] }

const NAMES = ["Cozy Corner", "Pixel Pals", "The Study Hall", "Night Owls", "Anime Club", "Minecraft Builders", "Lo-fi Lounge", "Speedrun HQ", "Art Dump", "Chess Nerds"];
const PEOPLE = ["kit_rolls", "leo_builds", "mia_draws", "nova", "jay", "sunny_d"];
const links = new Map<string, MockLink>();
const texts = new Map<string, Partial<Record<PublicTextKind, { text: string; updatedAt: string }>>>();
/** Bots whose made-up texts `?mockPublicTexts=edited` has given them (once, so saving and resetting stick). */
const seeded = new Set<string>();
const ownerTerms = (name: string) => `# Rules for using ${name}

**Last updated:** November 8, 2026

## 1. Be kind
Don't use ${name} to spam or bully anyone. The Dice Goblins mods can block people who do.

## 2. No cheating
- Rolls are random.
- Trying to break the dice gets you taken off the **scoreboard**.

**Changes**

We may change these rules. We'll post in #announcements when we do.`;
const ownerPrivacy = (name: string) => `Dice Goblins privacy notice
${name} is run by the Dice Goblins server team. We keep as little about you as we can.

What we keep
Your Discord ID and your dice rolls, so the scoreboard works. Scores reset at the start of every season.

What we never do
We don't sell anything about you, and we don't read messages that aren't for ${name}.
- No ads
- No tracking outside Discord

Questions
Email privacy@dicegoblins.gg or visit https://dicegoblins.gg/privacy. Our address:
Dice Goblins LLC
123 Main Street
Austin, TX 78701`;
const releasedAt = "2026-11-10T21:04:00.000Z";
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

/** Who is looking at a public bot's dashboard (`?mockPublicViewer`), and the servers they share with it. */
type Viewer = "member" | "other-member" | "other-admin" | "admin" | "two" | "none" | "owner" | "fail" | "refused" | "password";
const DICE_GOBLINS = { id: "900000000000000002", name: "Dice Goblins", iconUrl: null };
const COZY_CORNER = { id: "900000000000000001", name: "Cozy Corner", iconUrl: null };
const sharedWith = (viewer: Viewer): PublicDashboard["servers"] =>
  viewer === "admin" ? [{ ...DICE_GOBLINS, rights: "manager" }]
    : viewer === "two" ? [{ ...COZY_CORNER, rights: "member" }, { ...DICE_GOBLINS, rights: "manager" }]
    : viewer === "member" ? [{ ...DICE_GOBLINS, rights: "member" }]
    : viewer === "other-member" ? [{ ...COZY_CORNER, rights: "member" }]
    : viewer === "other-admin" ? [{ ...DICE_GOBLINS, rights: "manager" }]
    : [];

/**
 * `pagesAt`: for the page routes asked for by a code (PageScope.code), the bot they are for and who is looking in that
 * server, or the server's refusals: the code's (404), pages off (404) and a server they don't share with it (403).
 */
export function mockPublicLinks(latency: () => Promise<unknown>, bots: () => MockBot[], search: string, signedIn: () => boolean = () => true): Pick<Api, "publicLink" | "setPublicLink" | "newPublicLinkCode" | "publicServers" | "removePublicServer" | "publicBot" | "publicDashboard" | "publicBotText" | "setPublicText" | "reportPublicBot"> & {
  pagesAt(code: string, guild: string | null): { bot: string; viewer: "guildAdmin" | "member"; closed: boolean };
} {
  const params = new URLSearchParams(search);
  const viewer = (params.get("mockPublicViewer") ?? "member") as Viewer;
  const pagesOff = params.get("mockPublicPages") === "off";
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
    if (!link && ((bot.app && bot.releasedVersion !== null) || (startOn && (startOn === bot.name || startOn === bot.id)))) {
      link = { code: bot.name === "mochi" ? "demo" : `k3j9x${(made++).toString(36)}qz2m`, on: !bot.app, removed: new Set(), servers: bot.app ? [] : serversFor(startServers) };
      links.set(bot.id, link);
    }
    return link;
  };
  const refusal = (bot: MockBot): PublicLink["why"] | undefined =>
    why === "team_blocked" ? why : bot.releasedVersion === null ? "not_live" : bot.app ? "own_app" : why ?? undefined;
  const pageOn = (bot: MockBot) => available && bot.releasedVersion !== null && why !== "team_blocked" && why !== "name_reserved"
    && (!!bot.app || (!!linkOf(bot)?.on && !refusal(bot)));
  const savedOf = (bot: MockBot) => {
    if (params.get("mockPublicTexts") === "edited" && !seeded.has(bot.id)) {
      seeded.add(bot.id);
      texts.set(bot.id, { terms: { text: ownerTerms(bot.name), updatedAt: "2026-11-08" }, privacy: { text: ownerPrivacy(bot.name), updatedAt: "2026-11-09" } });
    }
    return texts.get(bot.id);
  };
  const textLink = (bot: MockBot, code: string, kind: PublicTextKind) => ({ url: `${window.location.origin}/b/${code}/${kind}`,
    edited: !!savedOf(bot)?.[kind], updatedAt: savedOf(bot)?.[kind]?.updatedAt ?? legalTextUpdatedAt(releasedAt) });
  const view = (bot: MockBot): PublicLink => {
    const link = linkOf(bot);
    const servers = link ? link.servers.filter((server) => !link.removed.has(server.guildId)).length : 0;
    const portalUrl = bot.app ? `https://discord.com/developers/applications/${bot.app.id}/information` : null;
    const refused = why === "team_blocked" ? why : bot.releasedVersion === null ? "not_live" : why === "name_reserved" ? why : null;
    const page: PublicLink["page"] = available && bot.app && refused ? { url: null, ownApp: true, portalUrl, terms: null, privacy: null, why: refused }
      : link && pageOn(bot) ? { url: `${window.location.origin}/b/${link.code}`, ownApp: !!bot.app, portalUrl,
      terms: textLink(bot, link.code, "terms"), privacy: textLink(bot, link.code, "privacy") } : null;
    const no = refusal(bot);
    return no ? { on: false, url: null, canTurnOn: false, why: no, servers, available, page }
      : { on: !!link?.on, url: link?.on ? `${window.location.origin}/b/${link.code}` : null, canTurnOn: true, servers, available, page };
  };
  const words: Record<NonNullable<PublicLink["why"]>, (name: string) => string> = {
    not_live: (name) => `Publish ${name} first. People add the version that's live.`,
    own_app: (name) => `${name} has its own app, so use that app's link.`,
    needs_server_storage: (name) => `Each server needs its own data first. Ask camel-builder to prepare ${name} so each server keeps its own data.`,
    name_reserved: () => "Pick a name that isn't another bot's or Discord's first.",
    team_blocked: (name) => `The camelBots team turned off ${name}'s link. Ask in the camelAI server if you think that's wrong.`,
  };
  const writable = (bot: MockBot) => {
    if (!available) throw new ApiError(404, "public_links_off", "Public links are off.");
    if (bot.sharing?.role === "collaborator") throw new ApiError(403, "owner_only", "Only its owner can change this.");
    if (why === "team_blocked") throw new ApiError(403, "public_link_blocked", words.team_blocked(bot.name));
  };
  const publicBot = (code: string) => {
    const bot = code === "demo" ? bots().find(entry => entry.name === "mochi") : bots().find(entry => linkOf(entry)?.code === code);
    // /b/demo is the mock's standalone public-page fixture, even before Settings has been opened.
    if (!bot || !available || why === "team_blocked" || why === "name_reserved" || bot.releasedVersion === null
      || (links.has(bot.id) && links.get(bot.id)!.code !== code)
      || (code !== "demo" && !pageOn(bot)) || (code === "demo" && links.has(bot.id) && !pageOn(bot))) {
      throw new ApiError(404, "link_off", "This link doesn't work anymore.");
    }
    return bot;
  };
  // As the server has it: pages on, and a released page a server's admin can open. Its callers await mockPagesReady.
  const hasDashboard = (bot: MockBot) => !pagesOff && mockPages.list(bot.id, "guildAdmin").length > 0;
  const publicView = (bot: MockBot, code: string) => ({
    code, ownApp: !!bot.app, dashboard: hasDashboard(bot), addUrl: `/b/${encodeURIComponent(code)}/add${bot.app ? "" : "?t=mock-page"}`,
    bot: { name: bot.name, avatarEmoji: bot.avatarEmoji, avatarColor: bot.avatarColor ?? null, picture: bot.picture ?? null,
      about: "Rolls dice, flips coins and keeps score for your game nights. Ask it for a random pick when nobody can decide.",
      commands: (madeUp !== null
        ? Array.from({ length: madeUp }, (_, index) => ({ name: `cmd${index + 1}`, description: `Made-up command ${index + 1}, to try paging 🎲` }))
        : [
          { name: "roll", description: "Roll dice, like 2d6" }, { name: "flip", description: "Flip a coin" },
          { name: "pick", description: "Pick one of your choices at random" }, { name: "score", description: "Show the scoreboard" },
        ]).map(command => ({ ...command, name: `/${bot.app ? "" : `${bot.name} `}${command.name}` })),
      asks: params.get("mockPublicAsks") === "none" ? [] : ["messages", "history"],
    },
  });
  return {
    async publicLink(id) {
      await latency();
      return view(find(id));
    },
    async setPublicLink(id, on, options = {}) {
      await latency();
      const bot = find(id);
      if (bot.sharing?.role === "collaborator") throw new ApiError(403, "owner_only", "Only its owner can change this.");
      if (on) writable(bot);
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
      writable(bot);
      if (bot.app) throw new ApiError(409, "link_fixed", `${bot.name}'s own app gives this link to Discord, so it can't change.`);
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
      await mockPagesReady();
      return publicView(publicBot(code), code);
    },
    async publicDashboard(code) {
      await latency();
      if (!signedIn()) throw new ApiError(401, "not_signed_in", "Sign in first.");
      const bot = publicBot(code);
      if (pagesOff) throw new ApiError(404, "pages_off", "Pages are disabled");
      if (viewer === "fail") throw new ApiError(503, "discord_unavailable", "Discord didn't answer. Try again in a moment.", 5);
      // Discord refused their sign-in: taken back in Discord, or an account that signed in without Discord.
      if (viewer === "refused") throw new ApiError(401, "discord_unauthorized", "Sign in with Discord again");
      if (viewer === "password") throw new ApiError(403, "discord_required", "This account signed in with a password: sign in with Discord to use your Discord servers");
      if (viewer === "owner") return { owner: true, botId: bot.id, servers: [] };
      const servers = sharedWith(viewer);
      return { owner: false, botId: servers.some((server) => server.rights === "manager") ? bot.id : null, servers };
    },
    pagesAt(code, guild) {
      const bot = publicBot(code);
      if (pagesOff) throw new ApiError(404, "pages_off", "Pages are disabled");
      const server = sharedWith(viewer).find((entry) => entry.id === guild);
      if (!server) throw new ApiError(403, "page_forbidden", "You no longer have access");
      return { bot: bot.id, viewer: server.rights === "manager" ? "guildAdmin" : "member", closed: viewer === "other-admin" };
    },
    async publicBotText(code, kind) {
      await latency();
      await mockPagesReady();
      const bot = publicBot(code), edited = savedOf(bot)?.[kind];
      return { ...publicView(bot, code), kind, text: edited?.text ?? null, updatedAt: edited?.updatedAt ?? legalTextUpdatedAt(releasedAt),
        ...(edited ? {} : { facts: legalFacts({ storage: why === "needs_server_storage" ? "bot" : "server", history: params.get("mockPublicAsks") !== "none" }, ["message"], !!bot.app) }) };
    },
    async setPublicText(id, kind, given) {
      await latency();
      const bot = find(id); writable(bot);
      if (given !== null && given.length > 2 * PUBLIC_TEXT_MAX) throw new ApiError(400, "text_too_long", `Shorten it to 20,000 characters. It has ${given.length.toLocaleString("en-US")}.`);
      const text = normalizePublicText(given ?? ""), chars = publicTextChars(text);
      if (chars > PUBLIC_TEXT_MAX) throw new ApiError(400, "text_too_long", `Shorten it to 20,000 characters. It has ${chars.toLocaleString("en-US")}.`);
      const saved = savedOf(bot) ?? {};
      if ((saved[kind]?.text ?? "") === text) return view(bot);
      if (text) saved[kind] = { text, updatedAt: new Date().toISOString().slice(0, 10) };
      else delete saved[kind];
      texts.set(id, saved);
      return view(bot);
    },
    async reportPublicBot(code, report) {
      await latency();
      publicBot(code);
      // What was sent, for tests (`window.mockPublicReport`): which page it came from, among the rest.
      (window as { mockPublicReport?: unknown }).mockPublicReport = { code, ...report };
    },
  };
}

/** Forget every link, for tests. */
export const resetMockPublicLinks = () => {
  links.clear();
  texts.clear();
  seeded.clear();
  made = 0;
};
