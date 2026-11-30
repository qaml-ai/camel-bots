import assert from "node:assert/strict";
import { test } from "node:test";
import { attachPictures, hasPictures, PictureReads, PICTURE_READ_WARNING, PICTURE_SERVER_WARNING } from "../src/discord/pictures.ts";
import { toDiscordMessage } from "../src/discord/validate.ts";
import type { OutgoingMessage } from "../src/types.ts";

const scope = { bot: "pictures", guild: "100000000000000001", preview: false };
const noRead = { read: async () => { throw new Error("ordinary messages must not read pictures"); } };

test("hasPictures finds raw picture slots and files with a string guild", () => {
  for (const value of [null, undefined, 12, [], "pic_hello", { content: "pic_hello" }, { files: {} },
    { embeds: [null], layout: 1, files: [null, "bad file", { guild: 5 }] }]) {
    assert.equal(hasPictures(value as OutgoingMessage), false);
  }
  assert.equal(hasPictures({ embeds: [{ thumbnail: { url: "pic_hello" } }] }), true);
  assert.equal(hasPictures({ files: [null, { guild: "" }] } as unknown as OutgoingMessage), true);
});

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
  for (const value of ["Hello", { content: "Text mentions pic_a" }, { files: [{ name: "card.png", data: new Uint8Array([1]) }] }, { embeds: [{ image: { url: "" } }] },
    { layout: [{ type: "gallery", items: [{ url: null }] }] }, { files: "bad files" }]) {
    assert.equal(await attachPictures(value as OutgoingMessage | string, noRead, scope, () => assert.fail("must not warn"),
      { targetGuild: () => assert.fail("must not look up the target") }), value);
  }
});

test("removing bound files clears their media slots and reads only raw pictures", async () => {
  const card = { name: "card.png", data: new Uint8Array([1]), guild: "another-server" };
  const url = "attachment://card.png", id = "pic_" + "a".repeat(26), warnings: string[] = [];
  const reads = new PictureReads();
  let targets = 0, storageReads = 0;
  const options = { targetGuild: async () => { targets++; return scope.guild; }, reads };
  const keep = { name: "keep.png", data: new Uint8Array([2]), contentType: "image/png" };
  const files = [card, { ...card, name: "second.png" }, keep];
  const embed = { image: { url }, thumbnail: { url: id }, author: { name: "A", icon_url: url }, footer: { text: "F", iconUrl: url } };
  const result = await attachPictures({ files, embeds: [embed] }, { read: async () => { storageReads++; return null; } },
    scope, line => warnings.push(line), options);
  assert.deepEqual(result, { files: [keep], embeds: [{ author: { name: "A" }, footer: { text: "F" } }] });
  assert.deepEqual(warnings, [PICTURE_SERVER_WARNING, "A picture was removed."]);
  assert.equal(targets, 1);
  assert.equal(storageReads, 1);

  const layout = await attachPictures({ files, layout: [{ type: "container", components: [
    { type: "file", url }, { type: "gallery", items: [{ url }, { url: "attachment://keep.png" }] },
    { type: "section", text: "Caption", accessory: { type: "thumbnail", url } },
  ] }] }, noRead, scope, line => warnings.push(line), options);
  assert.deepEqual(layout, { files: [keep], layout: [{ type: "container", components: [
    { type: "gallery", items: [{ url: "attachment://keep.png" }] }, { type: "text", content: "Caption" },
  ] }] });
  assert.equal(targets, 2);
  assert.deepEqual(warnings.slice(2), [PICTURE_SERVER_WARNING]);
  for (let i = 1; i < 10; i++) assert.equal(reads.take(scope.bot), true);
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

test("an unknown target gets one warning and a text layout when all its pictures drop out", async () => {
  const warnings: string[] = [], file = { name: "card.png", data: new Uint8Array([1]), guild: scope.guild };
  const result = await attachPictures({ files: [file], layout: [{ type: "container", components: [
    { type: "file", url: "attachment://card.png" }, { type: "gallery", items: [{ url: "pic_" + "a".repeat(26) }] },
  ] }] }, noRead, scope, line => warnings.push(line), { targetGuild: null });
  assert.deepEqual(result, { files: [], layout: [{ type: "text", content: PICTURE_SERVER_WARNING }] });
  assert.deepEqual(warnings, [PICTURE_SERVER_WARNING]);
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
