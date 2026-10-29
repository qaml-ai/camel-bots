/**
 * A server's emojis and stickers (ctx.discord.createEmoji and the rest; the manifest's `manageExpressions`): their
 * options checked as Discord would take them, their images' types read from their bytes (never from what the bot says
 * they are), and Discord's answers as bots see them. src/discord/host.ts acts on them; src/app/preview.ts records them.
 */

import { Buffer } from "node:buffer";
import type { EmojiOptions, ExpressionImage, ServerEmoji, ServerSticker, Snowflake, StickerOptions } from "../types.ts";
import { HostError, snowflake } from "./manage.ts";
import { STICKER_FORMATS, stickerUrl } from "./messages.ts";

export const EXPRESSION_LIMITS = Object.freeze({
  /** Discord's most for an emoji's image, and a sticker's. */
  emojiBytes: 256 * 1024,
  stickerBytes: 512 * 1024,
  /** Roles an emoji may be kept to. */
  emojiRoles: 25,
});

/** An emoji's name: 2-32 letters, digits and underscores (Discord's rule). */
const EMOJI_NAME = /^[A-Za-z0-9_]{2,32}$/;

/** A custom emoji as a message writes it, `<:name:id>` or `<a:name:id>` (animated). */
export const CUSTOM_EMOJI = /^<(a?):([A-Za-z0-9_]{1,32}):(\d{17,20})>$/;

/** A custom emoji's image on Discord's CDN. */
export const emojiUrl = (id: Snowflake, animated: boolean) => `https://cdn.discordapp.com/emojis/${id}.${animated ? "gif" : "png"}`;

/** An image's type, from its first bytes: PNG, JPEG, GIF or WebP, or null. */
export function imageType(data: Uint8Array): "image/png" | "image/jpeg" | "image/gif" | "image/webp" | null {
  const head = Buffer.from(data.buffer, data.byteOffset, Math.min(data.byteLength, 12));
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return "image/jpeg";
  if (head.length >= 6 && /^GIF8[79]a$/.test(head.subarray(0, 6).toString("latin1"))) return "image/gif";
  if (head.length >= 12 && head.subarray(0, 4).toString("latin1") === "RIFF" && head.subarray(8, 12).toString("latin1") === "WEBP") return "image/webp";
  return null;
}

const record = (value: unknown, name: string): Record<string, unknown> => {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new HostError(`${name} must be an object`);
  return value as Record<string, unknown>;
};
const kib = (bytes: number) => `${Math.ceil(bytes / 1024)} KiB`;

/** An image's bytes and type, for an emoji (PNG, JPEG, GIF or WebP) or a sticker (PNG, APNG or GIF). */
function checkImage(value: unknown, sticker: boolean): { data: Uint8Array; type: string } {
  const given = record(value, "image") as Partial<ExpressionImage>;
  if (!(given.data instanceof Uint8Array) || !given.data.byteLength) throw new HostError("image must be an attachment, a file (ctx.fetch's, ctx.images.generate's) or a custom emoji");
  const type = imageType(given.data);
  const allowed = sticker ? ["image/png", "image/gif"] : ["image/png", "image/jpeg", "image/gif", "image/webp"];
  if (!type || !allowed.includes(type)) throw new HostError(`image is ${type ?? given.contentType ?? "not an image"}; ${sticker ? "a sticker is a PNG, APNG or GIF" : "an emoji is a PNG, JPEG, GIF or WebP"}`);
  const max = sticker ? EXPRESSION_LIMITS.stickerBytes : EXPRESSION_LIMITS.emojiBytes;
  if (given.data.byteLength > max) throw new HostError(`image is ${kib(given.data.byteLength)}; Discord takes ${sticker ? "a sticker" : "an emoji"} of ${kib(max)} at most`);
  return { data: given.data, type };
}

const optionalGuild = (value: unknown) => (value === undefined || value === null ? undefined : snowflake(value, "guild"));

/** createEmoji's options: its name, image (as a data URI, as Discord takes it) and the roles it is kept to. */
export function checkEmojiOptions(value: EmojiOptions | unknown): { guild?: Snowflake; name: string; image: string; roles: Snowflake[] } {
  const given = record(value, "options");
  if (typeof given.name !== "string" || !EMOJI_NAME.test(given.name)) throw new HostError("name must be 2-32 letters, digits or underscores (an emoji's name, as in :party_cat:)");
  const { data, type } = checkImage(given.image, false);
  let roles: Snowflake[] = [];
  if (given.roles !== undefined && given.roles !== null) {
    if (!Array.isArray(given.roles) || given.roles.length > EXPRESSION_LIMITS.emojiRoles) throw new HostError(`roles must be an array of at most ${EXPRESSION_LIMITS.emojiRoles} role ids`);
    roles = [...new Set(given.roles.map((role, index) => snowflake(role, `roles[${index}]`)))];
  }
  const guild = optionalGuild(given.guild);
  return { ...(guild ? { guild } : {}), name: given.name, image: `data:${type};base64,${Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("base64")}`, roles };
}

/** createSticker's options, as Discord's form takes them. */
export function checkStickerOptions(value: StickerOptions | unknown): { guild?: Snowflake; name: string; tags: string; description: string; file: { name: string; data: Uint8Array; contentType: string } } {
  const given = record(value, "options");
  const name = typeof given.name === "string" ? given.name.trim() : "";
  if (name.length < 2 || name.length > 30) throw new HostError("name must be 2-30 characters");
  const tags = typeof given.tags === "string" ? given.tags.trim() : "";
  if (!tags || tags.length > 200) throw new HostError("tags must be 1-200 characters: the emoji or words the sticker comes up for (\"😂\", \"cat, happy\")");
  const description = given.description === undefined || given.description === null ? "" : typeof given.description === "string" ? given.description.trim() : null;
  if (description === null || (description.length && (description.length < 2 || description.length > 100))) throw new HostError("description must be empty or 2-100 characters");
  const { data, type } = checkImage(given.image, true);
  const guild = optionalGuild(given.guild);
  return { ...(guild ? { guild } : {}), name, tags, description, file: { name: `sticker.${type === "image/gif" ? "gif" : "png"}`, data, contentType: type } };
}

/** An emoji to delete: its id, or as a message writes it (`<:name:id>`). */
export function emojiId(value: unknown): Snowflake {
  const custom = typeof value === "string" ? CUSTOM_EMOJI.exec(value) : null;
  return custom ? custom[3]! : snowflake(value, "emoji");
}

/** An emoji in Discord's REST API, as far as this reads it. */
export interface RawEmoji { id: Snowflake; name: string; animated?: boolean; available?: boolean; roles?: Snowflake[] }
/** A sticker in Discord's REST API, as far as this reads it. */
export interface RawSticker { id: Snowflake; name: string; description?: string | null; tags?: string; format_type: number; available?: boolean }

export const serverEmoji = (raw: RawEmoji, mine: boolean): ServerEmoji => {
  const animated = raw.animated === true;
  return {
    id: raw.id, name: raw.name, animated, url: emojiUrl(raw.id, animated), mention: `<${animated ? "a" : ""}:${raw.name}:${raw.id}>`,
    roles: raw.roles ?? [], available: raw.available !== false, mine,
  };
};

export const serverSticker = (raw: RawSticker, mine: boolean): ServerSticker => {
  const format = STICKER_FORMATS[raw.format_type as keyof typeof STICKER_FORMATS] ?? "png";
  return { id: raw.id, name: raw.name, description: raw.description ?? "", tags: raw.tags ?? "", format, url: stickerUrl(raw.id, format), available: raw.available !== false, mine };
};
