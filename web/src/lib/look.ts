import type { AppPatch, ProfilePatch } from "@/api";
import { imageDataUri } from "./image";

/**
 * A bot's look in Discord: on Camel's app, its server profile (src/discord/server-profiles.ts, Settings' "Look in
 * Discord"); on its own app, the app's profile (src/discord/apps.ts, PATCH /users/@me and /applications/@me).
 */

/**
 * Characters of every About me kept for a line camelBots adds after it in Discord: none yet. (A fixed "Made with
 * camelBots" line is planned: set its length, and its separator, here, and every About me box takes that much less.)
 */
export const ABOUT_ME_RESERVED = 0;

/**
 * What can be typed: Discord's limits for a server profile's nick and bio (190), and for an own app's About me, its
 * application's description (400), less what's kept for that line.
 */
export const LOOK_LIMITS = Object.freeze({ name: 32, bio: 190 - ABOUT_ME_RESERVED, appAbout: 400 - ABOUT_ME_RESERVED });

/** The sizes pictures and banners are shrunk to: square, and Discord's 5:2 for a banner. */
const SIZES = { avatar: [512, 512], banner: [960, 384] } as const;

/**
 * A picture or banner file as both kinds of look take it: PNG when it fits, else JPEG (a server profile takes no WebP),
 * 700 KB at most.
 */
export const profileImage = (file: File, kind: keyof typeof SIZES) => imageDataUri(file, SIZES[kind][0], SIZES[kind][1], 700 * 1024, "image/jpeg");

/**
 * A new bot's look on Camel's app, made at Create: its picture with its About me, then its banner when there is one,
 * as separate saves: each carries one image at most, as the server takes 1 MB a request.
 */
export function camelLook(avatar: string, extras: { banner?: string; about?: string }): ProfilePatch[] {
  const about = extras.about?.trim();
  return [{ avatar, ...(about ? { bio: about } : {}) }, ...(extras.banner ? [{ banner: extras.banner }] : [])];
}

/**
 * What changes on your own app's profile at Create, against the app as Discord has it: the bot user's name and picture
 * (one request), its banner (another: each request carries one image at most, as the server takes 1 MB a request),
 * and its About me (another). Unchanged ones are left out.
 */
export function ownLookChanges(
  app: { name: string; description: string },
  draft: { name: string; avatar?: string; banner?: string | null; about?: string },
): { user: AppPatch; banner?: string | null; about?: string } {
  const user: AppPatch = {};
  const name = draft.name.trim();
  if (name !== app.name) user.name = name;
  if (draft.avatar !== undefined) user.avatar = draft.avatar;
  const about = draft.about?.trim();
  return { user, ...(draft.banner !== undefined ? { banner: draft.banner } : {}), ...(about !== undefined && about !== app.description ? { about } : {}) };
}
