import { test } from "node:test";
import assert from "node:assert/strict";
import { previewAsked, previewCommand, previewComponents, previewDefaults, previewForm, previewMentions, previewPicks, type PreviewInput } from "../src/api/bots.ts";
import type { PreviewAction } from "../src/app/preview.ts";

test("preview kinds follow an unambiguous command, component or message, without inventing input", () => {
  assert.deepEqual(previewAsked({ kind: "message", command: "settings", content: "" }), { kind: "command", command: "settings" });
  assert.deepEqual(previewAsked({ kind: "message", customId: "ticket:open", messageId: "123" }), { kind: "interaction", customId: "ticket:open", messageId: "123" });
  assert.deepEqual(previewAsked({ kind: "message", command: "apply", fields: { why: "test" } }), { kind: "interaction", customId: "apply", fields: { why: "test" } });
  for (const kind of ["command", "interaction"] as const) {
    assert.deepEqual(previewAsked({ kind, content: "hello", as: "pip" }), { kind: "message", content: "hello", as: "pip" });
    assert.deepEqual(previewAsked({ kind, attachments: ["file"] }), { kind: "message", attachments: ["file"] });
  }
  // Existing command-to-interaction recovery still supports attachments.
  assert.deepEqual(previewAsked({ kind: "interaction", command: "upload", attachments: ["file"] }), { kind: "command", command: "upload", attachments: ["file"] });
  assert.deepEqual(previewAsked({ kind: "command", customId: "upload", attachments: ["file"] }), { kind: "interaction", customId: "upload", attachments: ["file"] });
});

test("preview recovery leaves empty, ambiguous and unrelated events for validation", () => {
  const inputs: PreviewInput[] = [
    { kind: "message" }, { kind: "interaction" }, { kind: "command" },
    { kind: "interaction", fields: { why: "test" } },
    { kind: "interaction", customId: "apply", fields: {} },
    { kind: "interaction", content: "hello", modal: "apply" },
    { kind: "interaction", content: "hello", fields: {} },
    { kind: "message", content: "/settings", command: "settings" },
    { kind: "command", command: "settings", as: "pip" },
    { kind: "speech", content: "hello" }, { kind: "messageEdited", content: "changed" },
  ];
  for (const input of inputs) assert.deepEqual(previewAsked(input), input);
});

test("a kind left out is the one its fields name", () => {
  assert.deepEqual(previewAsked({ command: "settings", options: { mode: "on" } }), { kind: "command", command: "settings", options: { mode: "on" } });
  assert.deepEqual(previewAsked({ customId: "ticket:open", messageId: "123" }), { kind: "interaction", customId: "ticket:open", messageId: "123" });
  assert.deepEqual(previewAsked({ schedule: "daily" }), { kind: "schedule", schedule: "daily" });
  assert.deepEqual(previewAsked({ emoji: "✅", messageId: "123", action: "remove" }), { kind: "reaction", emoji: "✅", messageId: "123", action: "remove" });
  assert.deepEqual(previewAsked({ content: "hello", as: "pip" }), { kind: "message", content: "hello", as: "pip" });
  // A command with form values is its form, as with a kind given; a blank or empty field names nothing.
  assert.deepEqual(previewAsked({ command: "apply", fields: { why: "test" } }), { kind: "interaction", customId: "apply", fields: { why: "test" } });
  assert.deepEqual(previewAsked({ command: "settings", content: "  " }), { kind: "command", command: "settings", content: "  " });
  assert.deepEqual(previewAsked({ content: "hello", customId: "", fields: {} }), { kind: "message", content: "hello", fields: {} });
});

test("a kind left out is refused when no field names the event", () => {
  const none = /kind: which event to run\. No field names one: send kind, or one of command, customId, schedule, emoji or content$/;
  const inputs: Array<Omit<PreviewInput, "kind">> = [{}, { as: "alex" }, { content: "  " }, { command: "" }, { options: { mode: "on" } }, { messageId: "123" }, { attachments: ["file"] }, { feed: "https://example.com/rss" }];
  for (const input of inputs) assert.throws(() => previewAsked(input), none);
});

test("a kind left out is refused when its fields disagree, never guessed", () => {
  assert.throws(() => previewAsked({ command: "settings", content: "hello" }), /kind: command and content name different events: send kind to say which$/);
  assert.throws(() => previewAsked({ command: "settings", customId: "apply" }), /kind: command and customId name different events/);
  assert.throws(() => previewAsked({ schedule: "daily", emoji: "✅" }), /kind: schedule and emoji name different events/);
  assert.throws(() => previewAsked({ content: "hello", options: { mode: "on" } }), /kind: content means kind message, but options belongs to another event: send kind to say which$/);
  assert.throws(() => previewAsked({ content: "hello", messageId: "123", action: "add" }), /kind: content means kind message, but messageId and action belong to another event/);
  assert.throws(() => previewAsked({ schedule: "daily", webhook: "stripe" }), /kind: schedule means kind schedule, but webhook belongs to another event/);
  assert.throws(() => previewAsked({ emoji: "✅", options: { mode: "on" } }), /kind: emoji means kind reaction, but options belongs/);
});

test("a kind given always wins over what the fields would name", () => {
  assert.deepEqual(previewAsked({ kind: "messageEdited", content: "changed", messageId: "123" }), { kind: "messageEdited", content: "changed", messageId: "123" });
  assert.deepEqual(previewAsked({ kind: "twitch", content: "someone", action: "offline" }), { kind: "twitch", content: "someone", action: "offline" });
  // Fields that would conflict with no kind aren't refused here: the kind's own recovery and validation deal with them.
  assert.deepEqual(previewAsked({ kind: "message", content: "/settings", command: "settings" }), { kind: "message", content: "/settings", command: "settings" });
});

test("a builder's preview takes the one sensible value it left out, says so, and never guesses between several", async () => {
  const offered = { commands: ["roll"], forms: ["apply"], schedules: ["daily"], components: [{ customId: "ticket:open", messageId: "123456789012345678" }] };
  const offer = async () => offered;
  // A message or speech with no text says "hi".
  assert.deepEqual(await previewDefaults({ kind: "message" }, offer), { input: { kind: "message", content: "hi" }, defaulted: ['no content given: sent "hi"'] });
  assert.deepEqual(await previewDefaults({ kind: "message", content: "  " }, offer), { input: { kind: "message", content: "hi" }, defaulted: ['no content given: sent "hi"'] });
  assert.deepEqual(await previewDefaults({ kind: "speech" }, offer), { input: { kind: "speech", content: "hi" }, defaulted: ['no content given: said "hi"'] });
  // The only command, schedule, form or component.
  assert.deepEqual(await previewDefaults({ kind: "command", options: { sides: 6 } }, offer), { input: { kind: "command", options: { sides: 6 }, command: "roll" }, defaulted: ["no command given: ran /roll, the bot's only command"] });
  assert.deepEqual(await previewDefaults({ kind: "schedule" }, offer), { input: { kind: "schedule", schedule: "daily" }, defaulted: ['no schedule given: fired "daily", the bot\'s only schedule or alarm'] });
  assert.deepEqual(await previewDefaults({ kind: "interaction", fields: { why: "fun" } }, offer), { input: { kind: "interaction", fields: { why: "fun" }, customId: "apply" }, defaulted: ["no customId given: submitted /apply's form, the bot's only command with one"] });
  assert.deepEqual(await previewDefaults({ kind: "interaction" }, offer), {
    input: { kind: "interaction", customId: "ticket:open", messageId: "123456789012345678" },
    defaulted: ['no customId given: used "ticket:open" (message 123456789012345678), the only button or select the latest preview showed'],
  });
  // Several: an error naming them; none: one saying so.
  const many = { commands: ["roll", "flip"], forms: [], schedules: ["daily", "reminder-1"], components: [{ customId: "yes", messageId: "1" }, { customId: "no", messageId: "1" }] };
  await assert.rejects(previewDefaults({ kind: "command" }, async () => many), /command: which of the bot's commands to run \(its name, no \/\): "roll", "flip"/);
  await assert.rejects(previewDefaults({ kind: "schedule" }, async () => many), /schedule: which schedule or alarm to fire: "daily", "reminder-1"$/);
  await assert.rejects(previewDefaults({ kind: "interaction" }, async () => many), /the latest preview showed "yes" \(messageId 1\), "no" \(messageId 1\)$/);
  await assert.rejects(previewDefaults({ kind: "interaction", fields: { why: "x" } }, async () => many), /no command of the bot's has a form/);
  const none = { commands: [], forms: [], schedules: [], components: [] };
  await assert.rejects(previewDefaults({ kind: "command" }, async () => none), /the bot's manifest has no commands/);
  await assert.rejects(previewDefaults({ kind: "interaction" }, async () => none), /no preview has shown a button or select yet/);
  // Code that doesn't build: left as it was (the preview says why). What was given is never replaced, nor read for.
  assert.deepEqual(await previewDefaults({ kind: "command" }, async () => undefined), { input: { kind: "command" }, defaulted: [] });
  const unread = async () => assert.fail("not read when nothing is missing");
  for (const input of [{ kind: "command", command: "flip" }, { kind: "message", content: "yo" }, { kind: "interaction", customId: "no", messageId: "1" }, { kind: "schedule", schedule: "x" }] as PreviewInput[]) {
    assert.deepEqual(await previewDefaults(input, unread), { input, defaulted: [] });
  }
});

test("a builder's preview with no kind fills in what the kind its fields name leaves out", async () => {
  const unread = async () => assert.fail("not read when nothing is missing");
  assert.deepEqual(await previewDefaults({ content: "yo" }, unread), { input: { kind: "message", content: "yo" }, defaulted: [] });
  await assert.rejects(previewDefaults({}, unread), /kind: which event to run/);
});

test("a channel option for a kind the test server has none of (a category) says what it has, not \"()\"", () => {
  const owner = { id: "300000000000000001", name: "Ana" };
  const move = { name: "move", description: "d", options: [{ name: "category", description: "d", type: "channel" as const, channelTypes: ["category" as const] }] };
  assert.throws(() => previewMentions(move, { category: "general" }, owner),
    /category: the test server has no category channel \(only text channels try and general, and voice channels lounge and games\): give a Discord id/);
  // A Discord id is passed on as it is.
  assert.deepEqual(previewMentions(move, { category: "123456789012345678" }, owner), { options: { category: "123456789012345678" } });
});

test("the latest message with buttons or selects in a preview's actions gives its customIds", () => {
  const message = (customIds: string[]) => ({ components: [{ type: "row", components: customIds.map(customId => ({ type: "button", customId, label: customId })) }] });
  const actions = [
    { type: "reply", id: "1", message: message(["old"]) },
    { type: "send", id: "2", channel: "9", message: { layout: [{ type: "section", accessory: { type: "button", customId: "inner" } }] } },
    { type: "send", id: "3", channel: "9", message: { content: "no components" } },
  ] as unknown as PreviewAction[];
  assert.deepEqual(previewComponents(actions), [{ customId: "inner", messageId: "2" }]);
  assert.deepEqual(previewComponents([...actions, { type: "edit", channel: "9", messageId: "1", message: message(["a", "b", "a"]) }] as unknown as PreviewAction[]), [{ customId: "a", messageId: "1" }, { customId: "b", messageId: "1" }]);
  assert.deepEqual(previewComponents([]), []);
});

test("a preview names a command by its group and name (/giveaway create, /ember create), or by its name when that names one", () => {
  const manifest = { commands: [
    { name: "create", description: "Start a giveaway", group: "giveaway" },
    { name: "create", description: "Light an ember", group: "ember" },
    { name: "end", description: "End it", group: "giveaway" },
    { name: "roll", description: "Roll" },
  ] };
  assert.equal(previewCommand(manifest, "giveaway create")?.description, "Start a giveaway");
  assert.equal(previewCommand(manifest, "ember  create")?.description, "Light an ember");
  assert.equal(previewCommand(manifest, "end")?.group, "giveaway", "a name only one command has");
  assert.equal(previewCommand(manifest, "roll")?.group, undefined);
  assert.equal(previewCommand(manifest, "ember end"), undefined);
  assert.throws(() => previewCommand(manifest, "create"), /\/create is in more than one group \(\/giveaway create, \/ember create\): name it with its group, as "giveaway create"/);
});


const copied: import("../src/app/server-copy.ts").ServerCopy = {
  guild: "600000000000000000", readAt: 0, ownerRoles: [], botRole: null,
  server: { id: "600000000000000000", name: "Cozy Corner", icon: null, owner: "300000000000000001", members: 1, online: 1, boosts: 0, level: 0, systemChannel: null, createdAt: 0 },
  channels: [
    { id: "600000000000000001", guild: "600000000000000000", name: "Welcome", type: "text", topic: null, category: null, slowmode: 0, nsfw: false, position: 0, overwrites: [] },
    { id: "600000000000000002", guild: "600000000000000000", name: "Hangouts", type: "category", topic: null, category: null, slowmode: 0, nsfw: false, position: 1, overwrites: [] },
    { id: "600000000000000003", guild: "600000000000000000", name: "Music", type: "stage", topic: null, category: null, slowmode: 0, nsfw: false, position: 2, overwrites: [] },
  ],
  roles: [
    { id: "600000000000000011", name: "Helper", color: 0, position: 1, hoist: false, mentionable: true, managed: false, permissions: [] },
    { id: "600000000000000000", name: "@everyone", color: 0, position: 0, hoist: false, mentionable: false, managed: false, permissions: [] },
  ],
};
const pickerOwner = { id: "300000000000000001", name: "Ana" };
const madeCopy = { copy: copied, roles: [{ id: "700000000000000011", name: "Made" }], channels: [{ id: "700000000000000001", name: "Made room", type: "voice" as const }] };

test("preview picks copied channels and roles by name, mention or id, with the pretend and made ones", () => {
  const options = { name: "pick", description: "Pick", options: [{ name: "where", description: "Where", type: "channel" as const }, { name: "role", description: "Role", type: "role" as const }] };
  for (const where of ["#welcome", "WELCOME", "600000000000000001", "<#600000000000000001>"]) {
    assert.deepEqual(previewMentions(options, { where, role: "@helper" }, pickerOwner, madeCopy), {
      options: { where: "600000000000000001", role: "600000000000000011" },
      resolved: { roles: { "600000000000000011": { id: "600000000000000011", name: "Helper" } }, channels: { "600000000000000001": { id: "600000000000000001", name: "Welcome" } } },
    });
  }
  assert.deepEqual(previewPicks("channelSelect", ["#try", "lounge", "games", "Made room", "Music"], pickerOwner, madeCopy).values,
    ["100000000000000001", "100000000000000003", "100000000000000004", "700000000000000001", "600000000000000003"]);
  assert.deepEqual(previewPicks("roleSelect", ["Helper", "Made"], pickerOwner, madeCopy).values, ["600000000000000011", "700000000000000011"]);
  assert.deepEqual(previewPicks("userSelect", ["you", "alex", "sam"], pickerOwner, madeCopy).values, [pickerOwner.id, "200000000000000101", "200000000000000102"]);
  const channel = previewPicks("channelSelect", ["general"], pickerOwner, madeCopy);
  const role = previewPicks("roleSelect", ["Moderator"], pickerOwner, madeCopy);
  assert.equal(channel.resolved?.channels?.[channel.values[0]!]?.name, "general");
  assert.equal(role.resolved?.roles?.[role.values[0]!]?.name, "Moderator");
  assert.deepEqual(previewMentions(options, { where: "#General", role: "moderator" }, pickerOwner, madeCopy).options,
    { where: channel.values[0], role: role.values[0] });
  assert.deepEqual(previewPicks("roleSelect", ["900000000000000001"], pickerOwner, madeCopy), { values: ["900000000000000001"] });
  for (const input of [{ role: "@here" }, { where: "<#123>" }]) {
    assert.throws(() => previewMentions(options, input, pickerOwner, madeCopy), /read_test_server.*id/);
  }
  assert.throws(() => previewPicks("roleSelect", ["@everyone"], pickerOwner, madeCopy), /isn't one of Cozy Corner's/);
  assert.deepEqual(previewPicks("channelSelect", ["general"], pickerOwner).values, ["100000000000000002"]);
  assert.deepEqual(previewPicks("roleSelect", ["Moderator"], pickerOwner).values, ["100000000000000011"]);
});

test("copied channel picks filter real types and cap the names in a refusal", () => {
  const category = { name: "pick", description: "Pick", options: [{ name: "where", description: "Where", type: "channel" as const, channelTypes: ["category" as const] }] };
  assert.equal(previewMentions(category, { where: "hangouts" }, pickerOwner, madeCopy).options.where, "600000000000000002");
  assert.throws(() => previewMentions(category, { where: "Welcome" }, pickerOwner, madeCopy), /isn't one of Cozy Corner's \(Hangouts\)/);
  const voice = { ...category, options: [{ ...category.options[0]!, channelTypes: ["voice" as const] }] };
  assert.equal(previewMentions(voice, { where: "Made room" }, pickerOwner, madeCopy).options.where, "700000000000000001");
  const forum = { ...category, options: [{ ...category.options[0]!, channelTypes: ["forum" as const] }] };
  const forumId = previewMentions(forum, { where: "none" }, pickerOwner, madeCopy).options.where;
  assert.match(String(forumId), /^\d{17,20}$/);
  assert.deepEqual(previewPicks("channelSelect", ["none"], pickerOwner, madeCopy, ["forum"]).values, [forumId]);
  const form = previewForm({ title: "Pick", fields: [{ id: "where", label: "Where", type: "channelSelect", channelTypes: ["forum"] }] },
    { selected: { where: ["none"] } }, [], pickerOwner, madeCopy);
  assert.deepEqual(form.selected, { where: [forumId] });
  assert.notEqual(previewMentions(voice, { where: "none" }, pickerOwner, madeCopy).options.where, forumId);
  assert.throws(() => previewMentions(forum, { where: "Welcome" }, pickerOwner, madeCopy), /Cozy Corner has no forum channel \(only Welcome, Hangouts, Music, try, lounge, games or Made room\)/);
  const many = { ...madeCopy, copy: { ...copied, roles: Array.from({ length: 28 }, (_, i) => ({ ...copied.roles[0]!, id: String(600000000000000100n + BigInt(i)), name: `Role${i}` })) } };
  assert.throws(() => previewPicks("roleSelect", ["@everyone"], pickerOwner, many), /Role24 and 4 more\)/);
});

test("made-up previews resolve typed channels, roles and users across command and select inputs", () => {
  for (const type of ["category", "voice", "announcement", "forum", "stage", "media", "thread"] as const) {
    const spec = { name: "pick", description: "Pick", options: [{ name: "where", description: "Where", type: "channel" as const, channelTypes: [type] }] };
    const pick = previewMentions(spec, { where: "Tickets" }, pickerOwner);
    const id = String(pick.options.where);
    assert.match(id, /^8\d{18}$/);
    assert.equal(pick.resolved?.channels?.[id]?.name, "Tickets");
    assert.deepEqual(previewPicks("channelSelect", ["#tickets"], pickerOwner, undefined, [type]).values, [id]);
    for (const where of ["try", "100000000000000001", "<#100000000000000001>"]) {
      assert.throws(() => previewMentions(spec, { where }, pickerOwner), /where:/);
    }
  }
  const ids = previewPicks("channelSelect", ["teste-ocre", "teste-infinito", "teste-autrora"], pickerOwner, undefined, ["category"]).values;
  assert.equal(new Set(ids).size, 3);
  for (const [kind, name] of [["roleSelect", "Test Member"], ["roleSelect", "Verified"], ["userSelect", "Taylor"]] as const) {
    const pick = previewPicks(kind, [name], pickerOwner);
    assert.match(pick.values[0]!, /^8\d{18}$/);
    assert.deepEqual(previewPicks(kind, ["@" + name.toLowerCase()], pickerOwner).values, pick.values);
  }
});

test("temporary picks respect existing targets, type restrictions and invalid input", () => {
  const made = { roles: [], channels: [{ id: "700000000000000001", name: "Fronteira", type: "category" as const }], standIns: new Map() };
  assert.deepEqual(previewPicks("channelSelect", ["fronteira"], pickerOwner, made, ["category"]).values, ["700000000000000001"]);
  assert.equal(made.standIns.size, 0);
  const unknown = "12345678901234567";
  assert.deepEqual(previewPicks("channelSelect", [unknown], pickerOwner, made, ["text"]), { values: [unknown] });
  assert.equal(made.standIns.size, 0);
  assert.deepEqual(previewPicks("channelSelect", [unknown], pickerOwner, made, ["stage", "voice"]), { values: [unknown] });
  assert.equal(made.standIns.get(unknown).type, "stage");
  assert.throws(() => previewPicks("channelSelect", [unknown], pickerOwner, made, ["category"]), /already identifies/);
  assert.throws(() => previewPicks("channelSelect", ["600000000000000001"], pickerOwner, madeCopy, ["category"]), /Hangouts/);
  assert.throws(() => previewPicks("roleSelect", ["<@&100000000000000000>"], pickerOwner), /@everyone/);
  assert.throws(() => previewPicks("userSelect", ["Taylor"], pickerOwner, madeCopy), /you, alex or sam/);
  assert.throws(() => previewPicks("mentionableSelect", ["Taylor"], pickerOwner), /you, alex, sam/);
  for (const value of ["", " ", "123", "1234567890123456789012", "<#123>", "<@&123>", "@everyone", "@here", "##bad", "a\nb"]) {
    for (const type of ["channelSelect", "roleSelect", "userSelect"]) {
      assert.throws(() => previewPicks(type, [value], pickerOwner, undefined, ["category"]), /values\[0\]/);
    }
  }
});

test("one unknown channel ID must satisfy every option regardless of order", () => {
  const id = "12345678901234567";
  const category = { name: "category", description: "Parent", type: "channel" as const, channelTypes: ["category" as const] };
  const destination = { ...category, name: "destination", channelTypes: ["text" as const] };
  const values = { destination: id, category: id };
  for (const options of [[category, destination], [destination, category]]) {
    assert.throws(() => previewMentions({ name: "tickets", description: "Tickets", options }, values, pickerOwner), /incompatible channel types/);
  }
  const made = { roles: [], channels: [], standIns: new Map() };
  const options = [{ ...destination, channelTypes: ["forum" as const, "category" as const] }, category];
  assert.deepEqual(previewMentions({ name: "tickets", description: "Tickets", options }, values, pickerOwner, made).options, values);
  assert.equal(made.standIns.get(id).type, "category");
  const staff = previewPicks("roleSelect", ["try"], pickerOwner);
  assert.equal(staff.resolved?.roles?.[staff.values[0]!]?.name, "try");
});
