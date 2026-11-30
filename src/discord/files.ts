/**
 * Files on a bot's message, uploaded as Discord attachments (multipart `files[n]`, with `attachments` in the payload).
 * Discord takes 20 MiB a file on an unboosted server (10 until 2026-09-03), and a bot gets 10 files of the types below.
 */

import type { OutgoingFile } from "../types.ts";
import { ValidationError } from "./validate.ts";

export const FILE_LIMITS = Object.freeze({
  files: 10,
  /** One file: Discord's limit without a server boost. */
  bytes: 20 * 1024 * 1024,
  /** All of a message's files: what crosses from the sandbox (codemode's totalToolBytes) and to Discord in one request. */
  totalBytes: 24 * 1024 * 1024,
  name: 100,
});

/**
 * The types a bot may upload, by extension: pictures, sound, video, documents, and text and data files (code people
 * paste into a game or config, such as Roblox's XML models, .rbxmx: #291). Nothing a computer runs when opened
 * (executables, scripts Windows runs, installers), nor archives or HTML, which could carry them.
 */
export const FILE_TYPES: Readonly<Record<string, string>> = Object.freeze({
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp",
  txt: "text/plain", log: "text/plain", md: "text/markdown", csv: "text/csv", tsv: "text/tab-separated-values", json: "application/json",
  xml: "application/xml", yaml: "application/yaml", yml: "application/yaml", toml: "application/toml", pdf: "application/pdf",
  lua: "text/x-lua", luau: "text/x-luau", rbxmx: "application/x-roblox-rbxmx", rbxlx: "application/x-roblox-rbxlx",
  mp3: "audio/mpeg", ogg: "audio/ogg", wav: "audio/wav", m4a: "audio/mp4", flac: "audio/flac",
  mp4: "video/mp4", mov: "video/quicktime", mkv: "video/x-matroska", webm: "video/webm",
});
const ALLOWED = new Set(Object.values(FILE_TYPES));

/** A file's name: letters, digits, `.`, `_` and `-`, with one of FILE_TYPES' extensions. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]*\.([A-Za-z0-9]+)$/;

/** Check a message's files: their count, names (unique), types and sizes. Returns them with their content types. */
export function checkFiles(value: unknown): Array<Required<Omit<OutgoingFile, "guild">>> {
  if (!Array.isArray(value)) throw new ValidationError("files must be an array");
  if (value.length > FILE_LIMITS.files) throw new ValidationError(`files has ${value.length} items; the limit is ${FILE_LIMITS.files}`);
  const names = new Set<string>();
  let total = 0;
  return value.map((entry, i) => {
    const at = `files[${i}]`;
    const file = entry as Partial<OutgoingFile> | null;
    if (!file || typeof file !== "object" || !(file.data instanceof Uint8Array)) throw new ValidationError(`${at} must have a name and data`);
    const name = file.name;
    if (typeof name !== "string" || name.length > FILE_LIMITS.name || !NAME.test(name)) {
      throw new ValidationError(`${at}.name must be up to ${FILE_LIMITS.name} letters, digits, ".", "_" or "-", with an extension (${Object.keys(FILE_TYPES).join(", ")})`);
    }
    if (names.has(name)) throw new ValidationError(`${at}.name "${name}" is used twice in this message`);
    names.add(name);
    const extension = NAME.exec(name)![1]!.toLowerCase();
    const contentType = file.contentType ?? FILE_TYPES[extension];
    if (!contentType || !ALLOWED.has(contentType)) throw new ValidationError(`${at} is ${contentType ?? `a .${extension} file`}; files are ${Object.keys(FILE_TYPES).join(", ")}`);
    if (file.data.byteLength === 0) throw new ValidationError(`${at} is empty`);
    if (file.data.byteLength > FILE_LIMITS.bytes) throw new ValidationError(`${at} is ${mib(file.data.byteLength)}; the limit is ${mib(FILE_LIMITS.bytes)} a file`);
    total += file.data.byteLength;
    if (total > FILE_LIMITS.totalBytes) throw new ValidationError(`files are over ${mib(FILE_LIMITS.totalBytes)} in all`);
    return { name, data: file.data, contentType };
  });
}

const mib = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(bytes % (1024 * 1024) ? 1 : 0)} MiB`;
