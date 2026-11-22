// Forms (modals): declared in the manifest, checked against Discord's limits, built as Discord's modal, read back.
import { test } from "node:test";
import assert from "node:assert/strict";
import { avatarUrl } from "../src/discord/api.ts";
import type { BotManifest, BotModal } from "../src/types.ts";
import { manifestProblems } from "../src/discord/commands.ts";
import { modalComponents, modalProblems, modalResponse, readModalSubmit } from "../src/discord/modals.ts";
import { BotManifestSchema } from "../src/runtime/bundle.ts";

const problem = (modal: unknown) => modalProblems("modal", modal).join("; ");
const form = (...fields: unknown[]) => ({ title: "Apply", fields }) as BotModal;

test("every kind of field becomes Discord's component, in a label with its description", () => {
  const modal = form(
    { type: "text", content: "## Staff application" },
    { id: "why", label: "Why?", description: "A few lines", style: "paragraph", max: 500, value: "Because" },
    { id: "team", label: "Team", type: "select", options: [{ label: "Mods", value: "mods", emoji: "🛡️", default: true }, { label: "Events", value: "events", emoji: "<:party:123456789012345678>" }, { label: "VIP", value: "vip", emoji: "<a:sparkle:123456789012345679>" }], max: 2, required: false, min: 0 },
    { id: "where", label: "Where", type: "channelSelect", channelTypes: ["text"] },
    { id: "proof", label: "Proof", type: "file", max: 3, fileTypes: ["image", ".PDF"] },
  );
  assert.deepEqual(modalResponse("f:mochi1:apply:go", modal), {
    type: 9,
    data: {
      custom_id: "f:mochi1:apply:go",
      title: "Apply",
      components: [
        { type: 10, content: "## Staff application" },
        { type: 18, label: "Why?", description: "A few lines", component: { type: 4, custom_id: "why", style: 2, required: true, max_length: 500, value: "Because" } },
        { type: 18, label: "Team", component: { type: 3, custom_id: "team", options: [
          { label: "Mods", value: "mods", emoji: { name: "🛡️" }, default: true },
          { label: "Events", value: "events", emoji: { name: "party", id: "123456789012345678" } },
          { label: "VIP", value: "vip", emoji: { name: "sparkle", id: "123456789012345679", animated: true } },
        ], min_values: 0, max_values: 2, required: false } },
        { type: 18, label: "Where", component: { type: 8, custom_id: "where", min_values: 1, max_values: 1, channel_types: [0], required: true } },
        { type: 18, label: "Proof", component: { type: 19, custom_id: "proof", min_values: 1, max_values: 3, required: true, file_types: ["image", ".pdf"] } },
      ],
    },
  });
  const choices = form(
    { id: "level", label: "Level", type: "radio", options: [{ label: "New", value: "new" }, { label: "Old", value: "old", default: true }] },
    { id: "days", label: "Days", type: "checkboxes", options: [{ label: "Sat", value: "sat" }, { label: "Sun", value: "sun" }] },
    { id: "rules", label: "I read the rules", type: "checkbox", default: true },
    { id: "who", label: "Who", type: "mentionableSelect", max: 5 },
  );
  assert.deepEqual(modalComponents(choices).components.map((c) => c.component), [
    { type: 21, custom_id: "level", options: [{ label: "New", value: "new" }, { label: "Old", value: "old", default: true }], required: true },
    { type: 22, custom_id: "days", options: [{ label: "Sat", value: "sat" }, { label: "Sun", value: "sun" }], min_values: 1, max_values: 2, required: true },
    { type: 23, custom_id: "rules", default: true },
    { type: 7, custom_id: "who", min_values: 1, max_values: 5, required: true },
  ]);
});

test("a form's limits: title, 1-5 fields, ids, labels, descriptions, choices, how many, and nothing Discord would refuse", () => {
  assert.equal(problem(form({ id: "a", label: "A" })), "");
  assert.match(problem({ title: "x".repeat(46), fields: [{ id: "a", label: "A" }] }), /title is 46 characters; the limit is 45/);
  assert.match(problem(form()), /fields needs 1 to 5/);
  assert.match(problem(form(...Array.from({ length: 6 }, (_, i) => ({ id: `f${i}`, label: "L" })))), /fields has 6 items; the limit is 5/);
  assert.match(problem(form({ type: "text", content: "hi" })), /asks nothing/);
  assert.match(problem(form({ id: "a", label: "A", description: "x".repeat(101) })), /description is 101 characters; the limit is 100/);
  assert.match(problem(form({ id: "a", label: "A", type: "radio", options: [{ label: "One", value: "1" }] })), /options needs at least 2/);
  assert.match(problem(form({ id: "a", label: "A", type: "radio", options: [{ label: "1", value: "1", default: true }, { label: "2", value: "2", default: true }] })), /one default at most/);
  assert.match(problem(form({ id: "a", label: "A", type: "checkboxes", options: Array.from({ length: 11 }, (_, i) => ({ label: `${i}`, value: `${i}` })) })), /options has 11 items; the limit is 10/);
  assert.match(problem(form({ id: "a", label: "A", type: "select", options: [{ label: "x", value: "x" }, { label: "y", value: "x" }] })), /the value "x" is used twice/);
  assert.match(problem(form({ id: "a", label: "A", type: "select", options: [{ label: "x", value: "x", emoji: ":fire:" }] })), /emoji must be a unicode emoji or <:name:id>/);
  // Discord supports emoji on modal select options only, not on radio or checkboxes options.
  assert.match(problem(form({ id: "a", label: "A", type: "radio", options: [{ label: "1", value: "1", emoji: "🔥" }, { label: "2", value: "2" }] })), /options\[0\] has no "emoji"/);
  assert.match(problem(form({ id: "a", label: "A", type: "checkboxes", options: [{ label: "1", value: "1", emoji: "🔥" }] })), /options\[0\] has no "emoji"/);
  // 0 only for a field that isn't required (Discord refuses min 0 on a required one).
  assert.match(problem(form({ id: "a", label: "A", type: "userSelect", min: 0 })), /min must be an integer from 1 to 25 \(0 only when it isn't required\)/);
  assert.equal(problem(form({ id: "a", label: "A", type: "userSelect", min: 0, required: false })), "");
  assert.match(problem(form({ id: "a", label: "A", type: "file", max: 11 })), /max must be an integer from max\(1, min\) to 10/);
  assert.match(problem(form({ id: "a", label: "A", type: "file", fileTypes: ["pdf"] })), /fileTypes must be 1-10 of image/);
  // Modals take no disabled components, a checkbox can't be required, and a misspelt field is an error rather than dropped.
  assert.match(problem(form({ id: "a", label: "A", type: "roleSelect", disabled: true })), /has no "disabled"/);
  assert.match(problem(form({ id: "a", label: "A", type: "checkbox", required: true })), /has no "required"/);
  assert.match(problem(form({ id: "a", label: "A", placehodler: "x" })), /has no "placehodler"/);
  assert.match(problem(form({ id: "a", label: "A", type: "slider" })), /type must be one of "input" \(the default\), "select"/);
});

test("the manifest's modals: named as commands are, each checked, and a command may open one by name", () => {
  const apply = form({ id: "why", label: "Why?" });
  const manifest: BotManifest = { modals: { apply }, commands: [{ name: "apply", description: "Apply", modal: "apply", ephemeral: true }] };
  assert.deepEqual(manifestProblems(manifest), []);
  assert.equal(BotManifestSchema.safeParse(manifest).success, true);
  const missing: BotManifest = { commands: [{ name: "apply", description: "Apply", modal: "nope" }] };
  assert.match(manifestProblems(missing).join(), /commands\[0\] \(apply\)\.modal: the manifest has no modal "nope"/);
  assert.equal(BotManifestSchema.safeParse(missing).success, false);
  const badName = { modals: { "Big Form": apply } };
  assert.match(manifestProblems(badName).join(), /modals\.Big Form: the name must be 1-32 lowercase/);
  assert.equal(BotManifestSchema.safeParse(badName).success, false);
  const badForm = { modals: { apply: { title: "", fields: [] } } } as never;
  assert.match(manifestProblems(badForm).join(), /modals\.apply\.title must not be empty/);
  const parsed = BotManifestSchema.safeParse(badForm);
  assert.equal(parsed.success, false);
  assert.match(JSON.stringify(parsed.error!.issues), /title must not be empty/, "the schema says what the edge would");
  assert.match(manifestProblems({ modals: Object.fromEntries(Array.from({ length: 26 }, (_, i) => [`m${i}`, apply])) }).join(), /at most 25 modals/);
});

test("a submit's values: text and radio in fields, selects and checkbox groups in selected, checkboxes, files, and resolved names", () => {
  const components = [
    { type: 10, id: 1 },
    { type: 18, id: 2, component: { type: 4, id: 3, custom_id: "why", value: "Because" } },
    { type: 18, component: { type: 21, custom_id: "level", value: "old" } },
    { type: 18, component: { type: 21, custom_id: "skipped", value: null } },
    { type: 18, component: { type: 3, custom_id: "team", values: ["mods"] } },
    { type: 18, component: { type: 22, custom_id: "days", values: [] } },
    { type: 18, component: { type: 5, custom_id: "who", values: ["300000000000000002"] } },
    { type: 18, component: { type: 23, custom_id: "rules", value: false } },
    { type: 18, component: { type: 19, custom_id: "proof", values: ["700000000000000001", "700000000000000009"] } },
    // An older modal's action row, with the bot's namespaced id.
    { type: 1, components: [{ type: 4, custom_id: "b:mochi1:note", value: "hi" }] },
  ];
  const resolved = {
    users: { "300000000000000002": { id: "300000000000000002", username: "bo", global_name: "Bo" } },
    attachments: { "700000000000000001": { id: "700000000000000001", filename: "cat.png", url: "https://cdn.discordapp.com/a/cat.png", content_type: "image/png", size: 3 } },
  };
  assert.deepEqual(readModalSubmit("mochi1", components as never, resolved), {
    fields: { why: "Because", level: "old", note: "hi" },
    selected: { team: ["mods"], days: [], who: ["300000000000000002"] },
    checked: { rules: false },
    files: { proof: [{ id: "700000000000000001", name: "cat.png", url: "https://cdn.discordapp.com/a/cat.png", contentType: "image/png", size: 3 }] },
    resolved: { users: { "300000000000000002": { id: "300000000000000002", name: "Bo", avatar: avatarUrl({ id: "300000000000000002" }) } } },
  });
  assert.deepEqual(readModalSubmit("mochi1", [], undefined), { fields: {} }, "a submit always has fields, as before");
});
