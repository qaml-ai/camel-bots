import { ABOUT_ME_MAX } from "@shared/made-with";
import type { AppPatch, ProfilePatch } from "@/api";
import { imageDataUri } from "./image";

/**
 * A bot's look in Discord: on Camel's app, its server profile (src/discord/server-profiles.ts, Settings' "Look in
 * Discord"); on its own app, the app's profile (src/discord/apps.ts, PATCH /users/@me and /applications/@me).
 */

/**
 * What can be typed: Discord's limit for a server profile's nick, and for an About me, what fits before the line
 * Camel adds at its end (@shared/made-with's ABOUT_ME_MAX: 150 on Camel's app, 360 on an own app).
 */
export const LOOK_LIMITS = Object.freeze({ name: 32, bio: ABOUT_ME_MAX.camelApp, appAbout: ABOUT_ME_MAX.ownApp });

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
