import { describe, expect, it } from "vitest";
import { outgoingMessageSchema, previewActionSchema } from "@/api/types";
import { accent, attachedFile, galleryColumns, layoutControls, layoutWords, mediaSource, textLines } from "./layout";

const files = [
  { name: "logo.png", contentType: "image/png", size: 10, url: "https://files.test/logo.png" },
  { name: "clip.mp4", contentType: "video/mp4", size: 10, url: "https://files.test/clip.mp4" },
  { name: "rules.pdf", contentType: "application/pdf", size: 10 },
];

describe("layout messages in the test channel", () => {
  it("reads a layout as the bot wrote it, and keeps one it can't draw as a note", () => {
    const message = {
      layout: [
        { type: "container", accentColor: 0x5865f2, spoiler: true, components: [
          { type: "section", text: ["## Tickets", "Open one"], accessory: { type: "button", customId: "open", label: "Open", style: "success" } },
          { type: "section", text: "Logo", accessory: { type: "thumbnail", url: "attachment://logo.png", description: "logo" } },
          { type: "separator", spacing: "large", divider: false },
          { type: "gallery", items: [{ url: "https://img.test/a.png", spoiler: true }] },
          { type: "file", url: "attachment://rules.pdf" },
          { type: "row", components: [{ type: "select", customId: "topic", disabled: true, options: [{ label: "Bug", value: "bug", emoji: "🐛", default: true }, { label: "VIP", value: "vip", emoji: "<:crown:123456789012345678>" }] }] },
        ] },
        { type: "text", content: "-# footer" },
      ],
    };
    expect(outgoingMessageSchema.parse(message)).toEqual(message);
    const action = previewActionSchema.parse({ type: "reply", message });
    expect(action.message?.layout?.[0]).toMatchObject({ type: "container", accentColor: 0x5865f2 });
    // A container in a container is not a layout Discord takes: the preview says it can't show it.
    const nested = previewActionSchema.parse({ type: "reply", message: { layout: [{ type: "container", components: [{ type: "container", components: [] }] }] } });
    expect(nested.message).toEqual({ content: "(a message the preview can't show yet)" });
  });

  it("splits text into Discord's headings, small text and lines", () => {
    expect(textLines("# Big\n## Mid\n### Small\n-# fine print\nplain **bold**\n#no space")).toEqual([
      { kind: "h1", text: "Big" }, { kind: "h2", text: "Mid" }, { kind: "h3", text: "Small" }, { kind: "small", text: "fine print" },
      { kind: "line", text: "plain **bold**" }, { kind: "line", text: "#no space" },
    ]);
  });

  it("shows media from https, or from the message's kept files by attachment:// name", () => {
    expect(mediaSource("https://img.test/a.png", files)).toEqual({ src: "https://img.test/a.png", video: false });
    expect(mediaSource("https://img.test/a.mp4?x=1", files)).toEqual({ src: "https://img.test/a.mp4?x=1", video: true });
    expect(mediaSource("attachment://logo.png", files)).toEqual({ src: "https://files.test/logo.png", video: false });
    expect(mediaSource("attachment://clip.mp4", files)).toEqual({ src: "https://files.test/clip.mp4", video: true });
    expect(mediaSource("attachment://rules.pdf", files)).toBeNull();
    expect(mediaSource("attachment://gone.png", files)).toBeNull();
    expect(attachedFile("attachment://rules.pdf", files)?.size).toBe(10);
    expect(attachedFile("https://x.test/rules.pdf", files)).toBeUndefined();
  });

  it("draws an accent bar and gallery grids as Discord does", () => {
    expect(accent(0x5865f2)).toBe("#5865f2");
    expect(accent(0xff)).toBe("#0000ff");
    expect(accent(undefined)).toBeUndefined();
    expect([1, 2, 3, 4, 5, 10].map(galleryColumns)).toEqual([1, 2, 3, 2, 3, 3]);
  });

  it("quotes a layout by its words", () => {
    expect(layoutWords([{ type: "container", components: [{ type: "section", text: ["## Tickets", "Open one"], accessory: { type: "thumbnail", url: "https://x.test/a.png" } }, { type: "separator" }] }, { type: "text", content: "-# footer" }]))
      .toBe("## Tickets\nOpen one\n-# footer");
    expect(layoutWords(undefined)).toBe("");
  });

  it("finds a layout's buttons and selects wherever they are, for what a click says", () => {
    const controls = layoutControls([
      { type: "container", components: [
        { type: "section", text: "x", accessory: { type: "button", customId: "open", label: "Open" } },
        { type: "row", components: [{ type: "select", customId: "topic", options: [], placeholder: "Topic" }] },
      ] },
      { type: "section", text: "y", accessory: { type: "thumbnail", url: "https://x.test/a.png" } },
      { type: "row", components: [{ type: "button", url: "https://x.test", label: "Docs" }] },
    ]);
    expect(controls.map((control) => control.type === "button" ? control.label : control.placeholder)).toEqual(["Open", "Topic", "Docs"]);
  });
});
