import type { LayoutComponent, MessageButton, MessagePicker, MessageSelect, OutgoingMessage } from "@/api";

/** What the test channel needs to draw a layout message (Discord's Components V2) as Discord does. */

type File = NonNullable<OutgoingMessage["files"]>[number];

/** A text display's line: Discord's headings (`#`, `##`, `###`) and small text (`-#`), or a plain line. */
export interface TextLine { kind: "h1" | "h2" | "h3" | "small" | "line"; text: string }

export function textLines(content: string): TextLine[] {
  return content.split("\n").map((line) => {
    const heading = /^(#{1,3}) (.*)$/.exec(line);
    if (heading) return { kind: (["h1", "h2", "h3"] as const)[heading[1].length - 1], text: heading[2] };
    if (line.startsWith("-# ")) return { kind: "small", text: line.slice(3) };
    return { kind: "line", text: line };
  });
}

/** A media item's or file component's file: one of the message's, by its `attachment://` name. */
export function attachedFile(url: string, files?: readonly File[]): File | undefined {
  if (!url.startsWith("attachment://")) return undefined;
  const name = url.slice("attachment://".length);
  return files?.find((file) => file.name === name);
}

/**
 * Where to show a media item from: its https URL, a file of the message where it is kept, or null (a file not kept,
 * shown by its name instead). `video` when it is one (a gallery shows videos too).
 */
export function mediaSource(url: string, files?: readonly File[]): { src: string; video: boolean } | null {
  if (!url.startsWith("attachment://")) return { src: url, video: /\.(mp4|webm|mov)(\?|$)/i.test(url) };
  const file = attachedFile(url, files);
  return file?.url ? { src: file.url, video: file.contentType.startsWith("video/") } : null;
}

/** A container's accent bar: its color as CSS, or none. */
export const accent = (color?: number) => (color === undefined ? undefined : `#${color.toString(16).padStart(6, "0")}`);

/** A gallery's grid, as Discord lays out 1 to 10 items: columns for the count. */
export const galleryColumns = (count: number) => (count === 1 ? 1 : count === 2 || count === 4 ? 2 : 3);

/** A layout's words, in order (a reply's quote of it): its texts and sections' texts. */
export function layoutWords(layout: readonly LayoutComponent[] = []): string {
  return layout.flatMap((component): string[] => component.type === "container" ? [layoutWords(component.components)]
    : component.type === "text" ? [component.content] : component.type === "section" ? [component.text].flat() : []).filter(Boolean).join("\n");
}

/** A layout's buttons and selects, wherever they are: in rows (in containers too) and as sections' accessories. */
export function layoutControls(layout: readonly LayoutComponent[] = []): Array<MessageButton | MessageSelect | MessagePicker> {
  return layout.flatMap((component): Array<MessageButton | MessageSelect | MessagePicker> => component.type === "container" ? layoutControls(component.components)
    : component.type === "row" ? component.components : component.type === "section" && component.accessory.type === "button" ? [component.accessory] : []);
}
