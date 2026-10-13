import type { AppPatch, ProfilePatch } from "@/api";
import { imageDataUri } from "./image";

/**
 * A bot's look in Discord: on Camel's app, its server profile (src/discord/server-profiles.ts, Settings' "Look in
 * Discord"); on its own app, the app's profile (src/discord/apps.ts, PATCH /users/@me and /applications/@me).
 */

/** Discord's limits: a server profile's nick and bio, and an own app's About me (its application's description). */
export const LOOK_LIMITS = Object.freeze({ name: 32, bio: 190, appAbout: 400 });

/** The sizes pictures and banners are shrunk to: square, and Discord's 5:2 for a banner. */
const SIZES = { avatar: [512, 512], banner: [960, 384] } as const;

/**
 * A picture or banner file as both kinds of look take it: PNG when it fits, else JPEG (a server profile takes no WebP),
 * 700 KB at most.
 */
export const profileImage = (file: File, kind: keyof typeof SIZES) => imageDataUri(file, SIZES[kind][0], SIZES[kind][1], 700 * 1024, "image/jpeg");

/** A new bot's look on Camel's app, made at Create: its picture, and the banner and About me when there are any. */
export function camelLook(avatar: string, extras: { banner?: string; about?: string }): ProfilePatch {
  const about = extras.about?.trim();
  return { avatar, ...(extras.banner ? { banner: extras.banner } : {}), ...(about ? { bio: about } : {}) };
}

/**
 * What changes on your own app's profile at Create, against the app as Discord has it: the bot user's name, picture and
 * banner (one request), and its About me (another). Unchanged ones are left out.
 */
export function ownLookChanges(app: { name: string; description: string }, draft: { name: string; avatar?: string; banner?: string | null; about?: string }): { user: AppPatch; about?: string } {
  const user: AppPatch = {};
  const name = draft.name.trim();
  if (name !== app.name) user.name = name;
  if (draft.avatar !== undefined) user.avatar = draft.avatar;
  if (draft.banner !== undefined) user.banner = draft.banner;
  const about = draft.about?.trim();
  return { user, ...(about !== undefined && about !== app.description ? { about } : {}) };
}
