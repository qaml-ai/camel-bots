// A bot's permissions in a channel (src/discord/reach.ts): Discord's order, server roles, then @everyone's, the
// roles' and the member's own overwrites; and what of View Channel, Send Messages and Read Message History it lacks.
import { test } from "node:test";
import assert from "node:assert/strict";
import { Permissions, isObfuscated } from "../src/discord/api.ts";
import { channelPermissions, missingIn, voiceMissing } from "../src/discord/reach.ts";
import { channelVisibility } from "../src/discord/visibility.ts";

const GUILD = "100000000000000001";
const ROLE = "800000000000000001";
const OTHER_ROLE = "800000000000000002";
const ME = { id: "700000000000000001", roles: [ROLE] };
const { VIEW_CHANNEL: VIEW, SEND_MESSAGES: SEND, READ_MESSAGE_HISTORY: HISTORY, ADMINISTRATOR } = Permissions;
const all = VIEW | SEND | HISTORY;
const role = (id: string, permissions: bigint) => ({ id, permissions: String(permissions) });
const overwrite = (id: string, type: number, allow: bigint, deny: bigint) => ({ id, type, allow: String(allow), deny: String(deny) });
const missing = (roles: ReturnType<typeof role>[], overwrites: ReturnType<typeof overwrite>[] = [], member = ME) =>
  missingIn(channelPermissions(GUILD, roles, member, overwrites));

test("a bot's channel permissions follow Discord's order", () => {
  assert.deepEqual(missing([role(GUILD, all)]), [], "@everyone's");
  assert.deepEqual(missing([role(GUILD, 0n), role(ROLE, all)]), [], "its role's");
  assert.deepEqual(missing([role(GUILD, VIEW), role(OTHER_ROLE, all)]), ["Send Messages", "Read Message History"], "not another role's");
  // A channel @everyone can't see is hidden from it too, unless an overwrite for its role or itself allows it.
  const hidden = overwrite(GUILD, 0, 0n, VIEW);
  assert.deepEqual(missing([role(GUILD, all)], [hidden]), ["View Channel", "Send Messages", "Read Message History"]);
  assert.deepEqual(missing([role(GUILD, all)], [hidden, overwrite(ROLE, 0, VIEW, 0n)]), []);
  assert.deepEqual(missing([role(GUILD, all)], [hidden, overwrite(ME.id, 1, VIEW, 0n)]), []);
  // Roles' overwrites: allows win over denies among them; the member's own overwrite wins over both.
  assert.deepEqual(missing([role(GUILD, all)], [overwrite(ROLE, 0, 0n, SEND), overwrite(OTHER_ROLE, 0, SEND, 0n)], { ...ME, roles: [ROLE, OTHER_ROLE] }), []);
  assert.deepEqual(missing([role(GUILD, all)], [overwrite(ROLE, 0, SEND, 0n), overwrite(ME.id, 1, 0n, SEND)]), ["Send Messages"]);
  // Another member's overwrite isn't its own.
  assert.deepEqual(missing([role(GUILD, all)], [overwrite("700000000000000002", 1, 0n, HISTORY)]), []);
  // Administrator passes every overwrite.
  assert.deepEqual(missing([role(GUILD, 0n), role(ROLE, ADMINISTRATOR)], [hidden, overwrite(ME.id, 1, 0n, all)]), []);
});

test("channels sent obfuscated (from 2026-11-16, for channels the app can't view) are told by their flag, never by a name read from them", () => {
  const hidden = { id: "200000000000000001", guild_id: GUILD, type: 0, name: "___hidden___", flags: 1 << 17 };
  const open = { id: "200000000000000002", guild_id: GUILD, type: 0, name: "general", flags: 0 };
  assert.equal(isObfuscated(hidden), true);
  assert.equal(isObfuscated({ ...hidden, flags: 0 }), true, "the placeholder name, should the flag be missing");
  assert.equal(isObfuscated({ ...open, flags: 1 << 4 }), false);
  assert.equal(isObfuscated(null), false);
  assert.deepEqual(channelVisibility("GUILD_CREATE", { id: GUILD, channels: [hidden, open] }), { guild: GUILD, complete: true, hidden: [hidden.id], visible: [open.id] });
  assert.equal(channelVisibility("GUILD_CREATE", { id: GUILD, unavailable: true }), null, "an outage says nothing");
  assert.deepEqual(channelVisibility("CHANNEL_UPDATE", hidden), { guild: GUILD, hidden: [hidden.id], visible: [], complete: false });
  assert.deepEqual(channelVisibility("CHANNEL_CREATE", open), { guild: GUILD, hidden: [], visible: [open.id], complete: false });
  assert.equal(channelVisibility("CHANNEL_UPDATE", { ...open, guild_id: undefined }), null, "a DM channel");
  assert.equal(channelVisibility("MESSAGE_CREATE", open), null);
});

test("a voice bot's app in a server: Connect when it listens, Speak when it talks too, from the server's roles", () => {
  const { CONNECT, SPEAK } = Permissions;
  const listens = { listen: true }, talks = { listen: true, speak: true };
  // Added before its version listened: the basics only.
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, all)], ME, talks), ["Connect", "Speak"]);
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, all)], ME, listens), ["Connect"]);
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, all), role(ROLE, CONNECT)], ME, talks), ["Speak"]);
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, all | CONNECT | SPEAK)], ME, talks), [], "@everyone's");
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, 0n), role(ROLE, ADMINISTRATOR)], ME, talks), []);
  // Not a voice bot: nothing to say.
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, 0n)], ME, {}), []);
  assert.deepEqual(voiceMissing(GUILD, [role(GUILD, 0n)], ME, null), []);
});
