import { createHash } from "node:crypto";
import { BOT_SDK } from "../runtime/typecheck.ts";
import { guideDoc } from "./guides.ts";

/**
 * The bot SDK's version for camel-builder: a stamp of what read_sdk_reference and read_guide answer (the .d.ts and
 * docs/guides.md), in its system prompt, and a note of what is new leading the person's next message when its
 * conversation last read them at another version (src/api/builder.ts `sdkNews`).
 *
 * Why: a long conversation keeps what it read days ago (an SDK part, an `Object.keys(ctx)` probe in a preview, or a
 * compaction's summary of them). On 2026-10-28 a builder that had read the SDK before ctx.decide deployed (16:23Z)
 * wrote a moderation bot with ctx.ai at 20:00Z, sure from its old reads that ctx had no decide; its system prompt said
 * to use it, and it trusted the types it remembered over that.
 */

/** The stamp: the .d.ts's text and docs/guides.md's guide text, excluding index metadata, hashed. */
export const SDK_STAMP = createHash("sha256")
  .update(BOT_SDK).update("\0").update(guideDoc("guides.md"))
  .digest("hex").slice(0, 10);

export interface SdkChange {
  /** The day it deployed (UTC, YYYY-MM-DD). */
  date: string;
  /** What it is, and where to read it: one line. */
  what: string;
}

/**
 * The SDK's additions of the last SDK_CHANGE_DAYS days, newest first: add one with each addition bots' code can use,
 * and delete those older than that (tests/sdk-version.test.ts fails on one). The reference holds everything; this only
 * tells a conversation that read it before what to read again.
 */
export const SDK_CHANGES: readonly SdkChange[] = [
  { date: "2026-11-24", what: "Other people's servers and DMs share half of a bot's and an owner's feed watches and Twitch follows (`read_guide` feeds, twitch)." },
  { date: "2026-11-22", what: "Selects: option `emoji` (Unicode/`<:name:id>`), `default`, `disabled`; modal `select` `emoji` (`read_sdk_reference`, `read_guide` replies)" },
  { date: "2026-11-22", what: "`ctx.images.renderSvg` and `ctx.images.encodePng`: fast, free deterministic PNG rendering for cards, banners and charts (`read_sdk_reference`)" },
  { date: "2026-11-20", what: "Buttons: `activity: true` opens the bot's screen inside Discord, `page` picks the page (`read_sdk_reference`)" },
  { date: "2026-11-20", what: "`<Page activity>`: the page that opens first when someone opens the bot inside Discord (`read_sdk_reference`)" },
  { date: "2026-11-18", what: "`ctx.othersServer`: true in someone else's server (reached by the public link, or a stranger's on an own app) (`read_sdk_reference`)" },
  { date: "2026-11-18", what: "`ctx.discord.getRole` says `managed`: a bot's or an integration's own role, which nobody can give or take (`read_sdk_reference`)" },
  { date: "2026-11-11", what: "Pages kit 2: `Person`, `Tag`, `DiscordLink`, `Window`; list `search`, `filters`, `paged`; `call.refuse`; `when`, `Section fact` (`read_guide` pages)." },
  { date: "2026-11-09", what: "Per-server data: `storage: \"server\"`, `ctx.shared`, `migrations`, `sharedMigrations` (`read_guide` server-data); `preview_data` takes `server`." },
  { date: "2026-11-08", what: "Bot pages: `read_guide` pages, `read_sdk_reference` for Ui, PageCall and @camel/ui props; `preview_ui` checks the draft as owner, manager or member." },
  { date: "2026-10-30", what: "`event.permissions` on buttons, selects and forms: the presser's permissions, no lookup (`read_sdk_reference`)" },
  { date: "2026-10-30", what: "`pingRoles` on messages (a role ping per message, personas too) and `ctx.discord.getRole` (`mentionable`, no flag) (`read_sdk_reference`)" },
  { date: "2026-10-30", what: "`ctx.commandPrefix`; message `event.parent`/`mentionsEveryone`; `botRole`; owner DMs without `messages` (`read_sdk_reference`)" },
  { date: "2026-10-30", what: "`ctx.decide` has its own daily allowance; `error.limit` \"day\" on AI errors, `limit` and `stoppedBy` on agent events (`read_sdk_reference`)" },
  { date: "2026-10-30", what: "agent `limits.contextTokens` (20,000 to 1,000,000) caps a model request's context (`read_sdk_reference`)" },
  { date: "2026-10-29", what: "`ctx.games.status`: native Minecraft, Bedrock, Source/CS2 and FiveM status; public servers, cached reads, real previews (`read_guide` games)" },
  { date: "2026-10-29", what: "Twitch: the manifest's `twitch`, the `twitch` event (go-live alerts), `ctx.twitch` (follow, stream, clips, videos; `read_guide` twitch)" },
  { date: "2026-10-29", what: "voice from code: `ctx.voice.say`, `prompt`; `playAudio` with `ctx.voice.play` and `audio` (MP3, Ogg Opus, WAV) (`read_guide` voice)" },
  { date: "2026-10-29", what: "ctx.discord: `pin`, emojis and stickers (`manageExpressions`), scheduled events (`read_sdk_reference`)" },
  { date: "2026-10-29", what: "RSS/Atom/YouTube: manifest.feeds, ctx.feeds watch/unwatch/list/read and feed events (`read_guide` feeds)" },
  { date: "2026-10-29", what: "`ctx.files.read`/`info`: a file's bytes (8 MiB) and a picture's size; ctx.fetch files to 20 MiB; mov and mkv attach (`read_sdk_reference`)" },
  { date: "2026-10-29", what: "`event.group` on commands and their forms' submits: two groups may share a command name (`giveaway create`, `ember create`) (`read_sdk_reference`)" },
  { date: "2026-10-28", what: "`ctx.sql.transaction` nests: one inside another is a savepoint, whose throw undoes only its writes (`read_sdk_reference`)" },
  { date: "2026-10-28", what: "`ctx.discord.fetchMember` needs no manifest flag: a staff check by role asks servers for nothing (`read_sdk_reference`)" },
  { date: "2026-10-28", what: "`messageEvents: \"addressed\"` in the manifest: only messages addressed to the bot reach it (`read_guide` messages)" },
  { date: "2026-10-28", what: "`ctx.decide`: typed decisions (moderate, classify, route, score), not `ctx.ai` (`read_guide` ai)" },
];
/** How old an entry of SDK_CHANGES may be. */
export const SDK_CHANGE_DAYS = 30;
/** A note lists this many changes at most, newest first, */
export const SDK_NOTE_ENTRIES = 5;
/** in about this many characters (the lines of changes). */
export const SDK_NOTE_CHARACTERS = 600;

/** The system prompt's line: the version, and what `<sdk-changed>` is. */
export const SDK_LINE = `SDK version \`${SDK_STAMP}\`. \`<sdk-changed>\` lists what changed since you last read it: reread those parts before code using them.`;

const DAY = 86_400_000;
const day = (at: Date) => at.toISOString().slice(0, 10);

/**
 * What a conversation is told when it last read the SDK at `read.stamp` (null: never; "": before stamps were recorded),
 * on `read.at` (null: unknown): null while it is current or never read; else a `<sdk-changed>` block with the changes
 * since that day (all those listed when unknown; a day's changes count when it read that day), capped, or a line saying
 * to reread when none listed is that new.
 */
export function sdkNote(read: { stamp: string | null; at: Date | null }, options: { now?: Date; stamp?: string; changes?: readonly SdkChange[] } = {}): string | null {
  const { now = new Date(), stamp = SDK_STAMP, changes = SDK_CHANGES } = options;
  if (read.stamp === null || read.stamp === stamp) return null;
  const oldest = day(new Date(now.getTime() - SDK_CHANGE_DAYS * DAY));
  const since = read.at ? day(read.at) : oldest;
  const fresh = [...changes].filter(change => change.date >= since && change.date >= oldest).sort((a, b) => b.date.localeCompare(a.date));
  const lines: string[] = [];
  let size = 0;
  for (const change of fresh) {
    const line = `- ${change.date}: ${change.what}`;
    if (lines.length >= SDK_NOTE_ENTRIES || (lines.length && size + line.length > SDK_NOTE_CHARACTERS)) break;
    lines.push(line);
    size += line.length + 1;
  }
  const more = fresh.length - lines.length;
  return [
    "<sdk-changed>",
    `The bot SDK changed since your conversation last read it (now version \`${stamp}\`).`,
    ...lines.length ? ["New since then:", ...lines, ...more ? [`…and ${more} more: reread the SDK reference`] : []] : [],
    lines.length
      ? "What you remember of the types, ctx's keys or the guides is out of date: before writing or changing code that touches these, reread the relevant parts of `read_sdk_reference` and the guides named."
      : "What you remember of the types, ctx's keys or the guides may be out of date: reread the relevant parts of `read_sdk_reference` and the guides you rely on before writing code.",
    "</sdk-changed>",
  ].join("\n");
}
