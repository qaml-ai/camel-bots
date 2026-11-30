/**
 * Files a person attached to a message to camel-builder, as the message tells it: a block after their own words, one
 * file a line (its path in camel-builder's workspace, name, type, size and, for a picture its model can't see, what the
 * picture shows). camel-builder opens them by path (set_bot_profile takes a picture's); the web chat shows them as the
 * person's attachments, not as words (splitAttached).
 *
 * No imports: the web app imports this file too, as `@shared/attached`.
 */

export interface AttachedFile {
  path: string;
  name: string;
  contentType: string;
  size: number;
  /** What a picture shows, for a model that can't see it; why it couldn't be said, when that failed. */
  shows?: string;
}

/**
 * The block, and after it the line camelRun's engine adds for each file it verified
 * (`Workspace attachment "<path>" at commit <hash> (<type>, <size> bytes).`, its pi agent-engine), which the chat's
 * history carries too.
 */
const BLOCK = /\n*<attached>\n[^\n]*\n((?:[^\n]*\n)*?)<\/attached>(?:\nWorkspace attachment "(?:[^"\\\n]|\\.)*" at commit [0-9a-f]+ \([^\n]*, \d+ bytes\)\.)*\s*$/;

/** The block for `files`; `sees`: whether camel-builder's model sees pictures (it opens them with read). */
export function attachedBlock(files: readonly AttachedFile[], sees: boolean): string {
  if (!files.length) return "";
  const lines = files.map(file => JSON.stringify({
    path: file.path, name: file.name, type: file.contentType, kb: Math.max(1, Math.ceil(file.size / 1024)), ...(file.shows ? { shows: file.shows } : {}),
  }).replace(/</g, "\\u003c"));
  const how = sees ? "Open a picture with read to see it." : "You can't see pictures: `shows` says what each one shows.";
  return ["<attached>", `The person attached ${files.length === 1 ? "this file" : "these files"} (in your workspace; set_bot_profile and set_app_pictures take a picture's path). ${how}`, ...lines, "</attached>"].join("\n");
}

/** A message's own words and the files it attached (by its block), or the text as it is when it has none. */
export function splitAttached(text: string): { text: string; files: Array<{ path: string; name: string; contentType: string }> } {
  const match = BLOCK.exec(text);
  if (!match) return { text, files: [] };
  const files = [];
  for (const line of match[1]!.split("\n")) {
    if (!line.trim()) continue;
    try {
      const file = JSON.parse(line) as { path?: unknown; name?: unknown; type?: unknown };
      if (typeof file.path === "string" && typeof file.name === "string") files.push({ path: file.path, name: file.name, contentType: typeof file.type === "string" ? file.type : "" });
    } catch {
      return { text, files: [] };
    }
  }
  return files.length ? { text: text.slice(0, match.index), files } : { text, files: [] };
}
