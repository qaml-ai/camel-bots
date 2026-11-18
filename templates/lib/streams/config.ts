// Stream alerts' code defaults: the switches camel-builder flips, the channels a creator's own bot follows, limits and
// timings. What a server's staff change themselves (where alerts go, the ping role, the words) is in settings.ts.

/** Twitch alerts, through camel's own Twitch app. False: YouTube only (no `twitch` in the manifest, no handler). */
export const TWITCH = true;

/**
 * A creator's own channels: followed in the bot's only server, and in any server where staff open setup. `id` is a
 * Twitch login ("sam_plays") or a YouTube channel id ("UC…"); `message` replaces the Live (or New video) message.
 * Twitch ones are heard through the manifest, YouTube ones through its feeds (index.ts).
 */
export const FEATURED: ReadonlyArray<{ platform: "twitch" | "youtube"; id: string; message?: string }> = [];

/** 🔔 Notify me and Make a ping role. Adds `roles` (Manage Roles), which the role checks need too. */
export const NOTIFY_ME = true;
/**
 * Alerts may ping @everyone (adds `mentionEveryone`): {ping} is @everyone when no ping role is set, and Make a ping role
 * makes a role only the bot can ping.
 */
export const PING_EVERYONE = false;
/** Members link their own Twitch channel (the Members link their own setting starts on). */
export const MEMBERS_START_ON = false;
/** Members' streams Twitch marks for mature audiences post (the Members' 18+ streams setting starts on). */
export const MATURE_START_ON = false;
/** The AI check of members' streams (their title and channel name). */
export const TITLE_CHECK = true;

/** Server channels and members' channels a server, and links one Add channels form takes. */
export const LIMITS = { server: 25, members: 25, perForm: 10 } as const;
/**
 * A server the bot's owner doesn't run (`ctx.othersServer`: a public link's, or a stranger's on the owner's own app) may
 * use at most half of what camel lets the bot follow: 20 YouTube feeds a bot and 100 Twitch channels a bot (README,
 * "Keys, requests and limits"), counted from that server's own rows. Twitch's 50 is above LIMITS' 25 a list today.
 */
export const OTHERS_SHARE = { youtube: 10, twitch: 50 } as const;
/** Twitch stream types that post: add "rerun" or "premiere" to post those too. */
export const TWITCH_TYPES: readonly string[] = ["live"];
export const COLORS = { twitch: 0x9146ff, youtube: 0xff0033, ended: 0x4f545c } as const;

const MINUTE = 60_000, HOUR = 3_600_000;
/** A live alert is refreshed once, this long after it posts (the first preview picture, a late title). */
export const REFRESH_AFTER = 5 * MINUTE;
/** A stream back this soon after it ended reuses its alert, without a ping. */
export const REUSE_MS = 10 * MINUTE;
/** Videos older than this are never posted (old ones made public). */
export const YT_FRESH = 48 * HOUR;
/** Posts from one YouTube channel in 10 minutes; the rest go in one "…and n more" line. */
export const YT_MAX_POSTS = 3;
export const YT_BURST_MS = 10 * MINUTE;
/** Servers one Twitch or feed event posts in; the rest go on from timers at once. */
export const FAN_PER_EVENT = 10;
/** A members' bio code: how long it lasts, and how many a server may start an hour. */
export const CODE_MS = 30 * MINUTE;
export const CODES_PER_HOUR = 20;
/** Cooldowns: Check a code, Notify me, /stream list, and a server's YouTube @name lookups in Add channels (the owner's quota). */
export const COOLDOWN = { check: MINUTE, notify: 3_000, list: 10_000, handle: 10_000 } as const;
/** The hourly safety net reads this many live channels at most; a channel staff removed stays blocked this long. */
export const SWEEP_LOGINS = 30;
export const BLOCK_MS = 90 * 24 * HOUR;
