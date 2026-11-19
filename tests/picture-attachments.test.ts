import assert from "node:assert/strict";
import { test } from "node:test";
import { attachPictures, PictureReads, PICTURE_READ_WARNING } from "../src/discord/pictures.ts";
import { toDiscordMessage } from "../src/discord/validate.ts";
import type { OutgoingMessage } from "../src/types.ts";

const scope = { bot: "pictures", guild: "100000000000000001", preview: false };
const noRead = { read: async () => { throw new Error("ordinary messages must not read pictures"); } };

test("messages without picture ids keep their identity, payload and validation warnings", async () => {
  const message = { content: "Hello", embeds: [{ title: "Title", author: { name: "Author" },
    footer: { text: "Footer", icon_url: "https://example.com/footer.png" },
    image: { url: "https://example.com/image.png" }, thumbnail: { url: "https://example.com/thumbnail.png" } }] };
  const baselineWarnings: string[] = [], warnings: string[] = [];
  const baseline = toDiscordMessage(message, { bot: scope.bot, allowEphemeral: false, warn: line => baselineWarnings.push(line) });
  const attached = await attachPictures(message, noRead, scope, () => assert.fail("the picture hook must not warn"));
  assert.equal(attached, message);
  assert.deepEqual(toDiscordMessage(attached, { bot: scope.bot, allowEphemeral: false, warn: line => warnings.push(line) }), baseline);
  assert.deepEqual(warnings, baselineWarnings);

  // Empty or malformed media/files belong to validation too; the hook cannot change their error order.
  for (const value of ["Hello", { content: "Text mentions pic_a" }, { embeds: [{ image: { url: "" } }] },
    { layout: [{ type: "gallery", items: [{ url: null }] }] }, { files: "bad files" }]) {
    assert.equal(await attachPictures(value as OutgoingMessage | string, noRead, scope, () => assert.fail("must not warn")), value);
  }
});

test("the picture hook resolves icons and media without depending on embed validation", async () => {
  const id = "pic_" + "a".repeat(26), gone = "pic_" + "b".repeat(26), reads: unknown[] = [], warnings: string[] = [];
  const bytes = new Uint8Array([1, 2, 3]);
  const pictures = { read: async (where: typeof scope, wanted: unknown) => {
    assert.deepEqual(where, scope); reads.push(wanted);
    return wanted === id ? { row: { format: "jpg" }, bytes } : null;
  } } as Parameters<typeof attachPictures>[1];
  const message = { embeds: [{ image: { url: id }, thumbnail: { url: gone },
    author: { name: "Author", icon_url: id }, footer: { text: "Footer", iconUrl: id } }, { image: { url: "" } }] };
  const attached = await attachPictures(message, pictures, scope, line => warnings.push(line));
  const url = `attachment://${id}.jpg`;
  assert.deepEqual(attached, { embeds: [{ image: { url }, author: { name: "Author", icon_url: url },
    footer: { text: "Footer", iconUrl: url } }], files: [{ name: `${id}.jpg`, data: bytes, contentType: "image/jpeg" }] });
  assert.deepEqual(reads, [id, gone]);
  assert.deepEqual(warnings, ["A picture was removed."]);
  assert.equal(message.embeds[0].author!.icon_url, id);
});

test("missing ids consume the event budget too; repeated slots within a message read once", async () => {
  const budget = new PictureReads(), warnings: string[] = [], read: unknown[] = [];
  const id = "pic_" + "a".repeat(26);
  const pictures = { read: async (_scope: unknown, id: unknown) => { read.push(id); return null; } };
  for (let i = 0; i < 11; i++) {
    await attachPictures({ content: "Hello", embeds: [{ image: { url: id }, thumbnail: { url: id } }] },
      pictures, scope, line => warnings.push(line), { reads: budget });
  }
  assert.equal(read.length, 10);
  assert.equal(warnings.at(-1), PICTURE_READ_WARNING);
});
