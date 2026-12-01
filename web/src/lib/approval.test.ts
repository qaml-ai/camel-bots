import { APPROVED_TOOLS } from "@shared/card-answers";
import { expect, it } from "vitest";
import type { Binding } from "@/api/types";
import { approvalWords, closedWords, pictureWords } from "./approval";

const mochi = { name: "mochi", status: "live" as const, releasedVersion: 2, bindings: [{ guildId: "g", guildName: "Dice Goblins", channelId: "c", channelName: "dice-tower", camelInstalled: true }] };

it("names the bot, the choice and each outcome on its template cards", () => {
  expect(approvalWords("bot__update_templates", {}, mochi)).toEqual({
    title: "Update mochi's ready-made parts?", detail: "It gets the fixes its templates got since, and goes live in its servers. Your own changes stay. If its checks fail, mochi stays as it is.",
    confirm: "Update it", tone: "blurple", cancel: "Not now", busy: "Updating…",
    done: "You updated mochi", declined: "Not updated", failed: "Didn't update",
  });
  const update = (pages: unknown) => approvalWords("update_templates", { pages }, mochi).detail;
  expect(update(["tickets", "moderation"])).toBe(update([]) + " It also adds these dashboard pages: tickets and moderation.");
  expect(update([])).toBe(approvalWords("update_templates", {}, mochi).detail);
  expect(approvalWords("bot__undo_template_update", {}, mochi)).toEqual({
    title: "Undo mochi's last template update?", detail: "mochi goes back to the code it had before, live in its servers as a new version.",
    confirm: "Undo it", tone: "blurple", cancel: "Keep it", busy: "Undoing…",
    done: "You undid the update", declined: "Kept the update", failed: "Didn't undo it",
  });
});

it("words publishing from the call, never the input's message", () => {
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, mochi)).toMatchObject({
    title: "Publish mochi's changes?",
    detail: "mochi in #dice-tower switches to its saved changes.",
    confirm: "Publish",
    tone: "green",
    cancel: "Not now",
    declined: "Not published",
  });
  // publish_bot answers with the version itself ({version, …}), and whether the draft changed since the last save.
  const published = approvalWords("bot__publish_bot", { bot: "b1" }, mochi, { bot: { id: "b1", name: "mochi" }, version: { version: 4, createdAt: "2026-10-08T09:00:00Z" }, unsavedDraft: false });
  expect(published).toMatchObject({ done: "You published v4", note: undefined });
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, mochi, { version: { version: 4 }, unsavedDraft: true }).note).toBe("Changes since the last save aren't in it.");
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, mochi, { version: 3 }).done).toBe("You published v3");
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, { ...mochi, status: "paused" }).detail).toBe("Makes its saved changes a new version. mochi stays paused until you resume it.");
  expect(approvalWords("bot__publish_bot", { bot: "b1" }, { ...mochi, status: "draft", releasedVersion: null, bindings: [] }).detail).toBe("Makes its saved changes a new version, ready to add to Discord.");
});

it("words publishing an earlier version as putting it live again", () => {
  expect(approvalWords("bot__publish_bot", { bot: "b1", version: 2 }, mochi)).toMatchObject({
    title: "Put v2 of mochi live again?",
    detail: "mochi in #dice-tower goes back to v2.",
    confirm: "Publish v2",
    cancel: "Not now",
    done: "You put v2 live again",
  });
  expect(approvalWords("bot__publish_bot", { bot: "b1", version: 1 }, { ...mochi, status: "paused" }).detail).toBe("v1 becomes its published version again. mochi stays paused until you resume it.");
});

it("words rolling back and deleting, a deleted bot's name from its result", () => {
  // The same buttons as the Discord DM card's: Roll back / Not now, Delete <name> / Keep it.
  expect(approvalWords("bot__rollback_bot", { bot: "b1", version: 1 }, mochi)).toMatchObject({ title: "Roll back mochi to v1?", confirm: "Roll back", cancel: "Not now", done: "You rolled back to v1", tone: "blurple" });
  expect(approvalWords("bot__rollback_bot", { bot: "b1" }, mochi)).toMatchObject({ title: "Roll back mochi to an earlier version?", confirm: "Roll back", cancel: "Not now" });
  expect(approvalWords("bot__rollback_bot", { bot: "b1", version: 1 }, mochi, { version: { version: 5 } }).done).toBe("You rolled back to v1 (as v5)");
  expect(approvalWords("bot__delete_bot", { bot: "b1" }, mochi)).toMatchObject({ title: "Delete mochi?", confirm: "Delete mochi", cancel: "Keep it", tone: "danger", done: "You deleted mochi" });
  // delete_bot answers {deleted: {id, name}}, and the bot is gone from the list.
  expect(approvalWords("bot__delete_bot", { bot: "b1" }, null, { deleted: { id: "b1", name: "mochi" } }).done).toBe("You deleted mochi");
});

it("remove_app names the app (its bot's, or the result's) and what happens to its bot", () => {
  const under = { ...mochi, app: { id: "1300", name: "Pebble", avatarUrl: null, status: "deleted" as const } };
  const words = approvalWords("bot__remove_app", { app: "1300" }, under);
  expect(words).toMatchObject({ title: "Remove Pebble from Camel?", confirm: "Remove it", cancel: "Keep it", tone: "danger", done: "You removed Pebble" });
  expect(words.detail).toBe("Pebble was deleted on Discord. mochi moves to Camel's app, in no server: its code, versions and data stay, and you can add it to Discord again. Pebble stops counting toward your apps.");
  // An app that runs no bot, named once it ran by its result.
  expect(approvalWords("bot__remove_app", { app: "1300" }, null).title).toBe("Remove this Discord app from Camel?");
  expect(approvalWords("bot__remove_app", { app: "1300" }, null, { removed: { id: "1300", name: "Pebble", status: "ready" } })).toMatchObject({
    detail: "Pebble stops counting toward your apps. Its commands are cleared; you can connect it again with its token if it still exists on Discord.",
    done: "You removed Pebble",
  });
});

it("asks plainly for any other tool that waits for an approval", () => {
  expect(approvalWords("bot__switch_app", { bot: "b1", app: "1300" }, mochi)).toMatchObject({
    title: "Allow “switch app”?",
    detail: "camel-builder wants to run this for mochi. It runs only if you allow it.",
    confirm: "Allow",
    cancel: "Not now",
    tone: "blurple",
  });
  expect(approvalWords("web_search", { query: "dice" }, null).detail).toBe("camel-builder wants to run this. It runs only if you allow it.");
});

it("shows a call's arguments only for a tool it has no words for", () => {
  // Every tool with its own words: never the box of ids.
  const args = { bot: "b1", version: 1, guild: "g", channel: "c", app: "1300", displayName: "Mochi", avatar: "/workspace/picture.png" };
  for (const tool of APPROVED_TOOLS) expect(approvalWords(`bot__${tool}`, args, mochi).generic, tool).toBeUndefined();
  expect(approvalWords("bot__switch_app", { bot: "b1", app: "1300" }, mochi).generic).toBe(true);
});

it("says why a call closed without an answer", () => {
  expect(closedWords("superseded")).toBe("Not answered: you sent a new message");
  expect(closedWords("expired")).toBe("Not answered in time");
  expect(closedWords("cancelled")).toBe("Stopped before you answered");
  expect(closedWords("declined")).toBeNull();
  expect(closedWords("done")).toBeNull();
});

it("words taking a bot out of a channel by the channel's name, from the bot, or from the result once it's gone", () => {
  expect(approvalWords("bot__uninstall", { bot: "b1", guild: "g", channel: "c" }, mochi)).toMatchObject({
    title: "Remove mochi from #dice-tower on Dice Goblins?",
    detail: "mochi stops reading and answering in #dice-tower on Dice Goblins. Its other channels, code and data stay; you can add it back any time.",
    confirm: "Remove it",
    cancel: "Keep it",
    tone: "danger",
    declined: "mochi stays in #dice-tower on Dice Goblins",
  });
  const gone = { ...mochi, bindings: [] };
  expect(approvalWords("bot__uninstall", { bot: "b1", guild: "g", channel: "c" }, gone, { removed: { channel: "c", channelName: "dice-tower", guildName: "Dice Goblins" } }).done).toBe(
    "You removed mochi from #dice-tower on Dice Goblins",
  );
  expect(approvalWords("bot__uninstall", { bot: "b1", guild: "g", channel: "x" }, gone).title).toBe("Remove mochi from that channel?");
});

it("words turning on Server Members for a bot's own app, by the app's name once it ran", () => {
  expect(approvalWords("bot__enable_server_members", { bot: "b1" }, mochi)).toMatchObject({
    title: "Let mochi's Discord app see members join and leave?",
    detail: "Turns on Discord's Server Members intent for mochi's Discord app, so mochi hears when people join and leave its servers (welcomes, auto-roles). It can then see who is in those servers.",
    confirm: "Turn it on",
    cancel: "Not now",
    tone: "blurple",
  });
  expect(approvalWords("bot__enable_server_members", { bot: "b1" }, mochi, { bot: { id: "b1", name: "mochi" }, app: { name: "Mochi App" } }).done).toBe("You turned on Server Members for Mochi App");
});

it("words set_bot_profile as a change to its look in Discord, naming each change, and clearing it as removing it", () => {
  const words = approvalWords("bot__set_bot_profile", { bot: "b1", displayName: "Mochi the Dice Goblin", bio: "Rolls dice\nfor the table.", avatar: "/workspace/dice.png", banner: "none" }, mochi);
  // The buttons of every change card of camel-builder's, as the Discord DM card's.
  expect(words).toMatchObject({ title: "Change mochi's look in Discord?", confirm: "Change it", cancel: "Not now", tone: "blurple", done: "You changed mochi's look", declined: "Look not changed" });
  // A new picture is shown on the card, from its file; the rest in words.
  expect(words.images).toEqual([{ label: "Picture", path: "/workspace/dice.png" }]);
  expect(words.detail).toBe("Name in Discord: “Mochi the Dice Goblin” · About me: “Rolls dice for the table.” · Banner: removed. It shows in its servers. DMs still show camelBot.");
  // "" goes back: its own name, no About me. "none" removes a picture, so camelBot's shows.
  expect(approvalWords("bot__set_bot_profile", { bot: "b1", displayName: "", bio: "" }, mochi).detail).toBe("Name in Discord: back to mochi · About me: removed. It shows in its servers. DMs still show camelBot.");
  expect(approvalWords("bot__set_bot_profile", { bot: "b1", avatar: "none" }, mochi).detail).toBe("Picture: removed, so camelBot's picture shows. It shows in its servers. DMs still show camelBot.");
  // An About me last ends the list itself.
  expect(approvalWords("bot__set_bot_profile", { bot: "b1", bio: "Rolls dice." }, mochi).detail).toBe("About me: “Rolls dice.” It shows in its servers. DMs still show camelBot.");
  expect(approvalWords("bot__set_bot_profile", { bot: "b1", clear: true }, mochi)).toMatchObject({
    title: "Remove mochi's look in Discord?",
    detail: "Its servers show camelBot again, unless another Camel bot there has a look. You can give it a look again any time.",
    confirm: "Remove it",
    cancel: "Keep it",
    done: "You removed mochi's look",
  });
  // No server with another Camel bot: one result, said plainly.
  expect(approvalWords("bot__set_bot_profile", { bot: "b1", clear: true }, mochi, undefined, { shared: false }).detail).toBe("Its servers show camelBot again. You can give it a look again any time.");
});

it("leaves out removing what its look doesn't have", () => {
  const removeAll = { bot: "b1", displayName: "", bio: "", avatar: "none", banner: "none" };
  const now = { displayName: "Mochi the Dice Goblin", bio: null, avatarUrl: "/api/bots/b1/profile/avatar/a1", bannerUrl: null };
  // A name and a picture, no About me or banner.
  expect(approvalWords("bot__set_bot_profile", removeAll, mochi, undefined, { current: now }).detail).toBe(
    "Name in Discord: back to mochi · Picture: removed, so camelBot's picture shows. It shows in its servers. DMs still show camelBot.",
  );
  // No look at all: nothing to remove.
  expect(approvalWords("bot__set_bot_profile", removeAll, mochi, undefined, { current: null }).detail).toBe("It shows in its servers. DMs still show camelBot.");
  // A new banner is a change, whatever it had.
  expect(approvalWords("bot__set_bot_profile", { bot: "b1", banner: "/workspace/b.png" }, mochi, undefined, { current: null }).images).toEqual([{ label: "Banner", path: "/workspace/b.png" }]);
});

it("names the servers where another bot's look shows, only when there are some", () => {
  const call = { bot: "b1", displayName: "Mochi" };
  expect(approvalWords("bot__set_bot_profile", call, mochi, undefined, { elsewhere: null }).detail).toBe("Name in Discord: “Mochi”. It shows in its servers. DMs still show camelBot.");
  // A bot with a look already: that one was added there first, and stays. (For one without, the card can't know, and
  // gets no `elsewhere`.)
  expect(approvalWords("bot__set_bot_profile", call, mochi, undefined, { elsewhere: "Dice Goblins, where goblin-gm's look shows" }).detail).toBe(
    "Name in Discord: “Mochi”. It shows in its servers, except in Dice Goblins, where goblin-gm's look shows. DMs still show camelBot.",
  );
});

it("words changing a bot's own app's picture or banner, from the call's files, by the bot's name or else its app's", () => {
  const juniper = { ...mochi, name: "juniper", app: { id: "1300", name: "Juniper", avatarUrl: null, status: "ready" as const } };
  expect(approvalWords("bot__set_app_pictures", { bot: "b1", avatar: "/workspace/drawings/c1-picture.jpg" }, juniper)).toMatchObject({
    title: "Change juniper's picture in Discord?",
    detail: "Everyone sees the change on Discord, in every server juniper is in.",
    confirm: "Change it",
    cancel: "Not now",
    tone: "blurple",
    done: "You changed juniper's picture",
    declined: "Left juniper's picture as it was",
    failed: "Didn't change juniper's picture",
    // The card shows what it would set (as set_bot_profile's does).
    images: [{ label: "Picture", path: "/workspace/drawings/c1-picture.jpg" }],
  });
  expect(approvalWords("bot__set_app_pictures", { bot: "b1", avatar: "/workspace/a.png", banner: "/workspace/b.png" }, juniper)).toMatchObject({
    title: "Change juniper's picture and banner in Discord?",
    images: [{ label: "Picture", path: "/workspace/a.png" }, { label: "Banner", path: "/workspace/b.png" }],
  });
  const off = approvalWords("bot__set_app_pictures", { bot: "b1", banner: "none" }, juniper);
  expect(off).toMatchObject({ title: "Remove juniper's banner in Discord?", confirm: "Remove it", cancel: "Keep it", done: "You removed juniper's banner" });
  expect(off.images).toBeUndefined();
  // An app that runs no bot: by its name, the result's once it ran.
  expect(approvalWords("bot__set_app_pictures", { app: "1300", avatar: "/workspace/a.png" }, null, { app: { name: "Juniper" } }).title).toBe("Change Juniper's picture in Discord?");
  expect(pictureWords({})).toEqual({ what: "picture", removes: false });
});

it("says where a live bot answers by its own places, not the servers other people added it to with its link", () => {
  const theirs = (guildId: string, channelId: string): Binding => ({ guildId, guildName: "Night Owls", channelId, channelName: "general", other: true });
  const own: Binding = mochi.bindings[0];
  const detail = (bindings: Binding[]) => approvalWords("bot__publish_bot", { bot: "b1" }, { ...mochi, bindings }).detail;
  // Someone else's server that comes first is not the place named, and is not one of the "more channels".
  expect(detail([theirs("a", "a1"), own])).toBe("mochi in #dice-tower switches to its saved changes.");
  expect(detail([theirs("a", "a1"), own, { ...own, channelId: "c2", channelName: "rolls" }, theirs("b", "b1")])).toBe("mochi in #dice-tower and 1 more channel switches to its saved changes.");
  // In other people's servers only: how many, two channels in one of them counting once.
  expect(detail([theirs("a", "a1"), theirs("a", "a2"), theirs("b", "b1")])).toBe("mochi in 2 other servers switches to its saved changes.");
  expect(detail([theirs("a", "a1")])).toBe("mochi in 1 other server switches to its saved changes.");
});

it("words the paid, free and restored made-with cards from the approved arguments", () => {
  const off = {
    title: "Take “Made with camelAI” off mochi?",
    detail: "This takes 100 credits now, then 100 every 30 days while you have them. If they run out, the line comes back.",
    confirm: "Take it off", tone: "blurple", cancel: "Not now", busy: "Taking it off…",
    done: "You took “Made with camelAI” off mochi", declined: "Kept “Made with camelAI” on mochi", failed: "Didn't take it off",
  };
  expect(approvalWords("bot__set_made_with", { bot: "b1", shown: false, credits: 100 }, mochi)).toEqual(off);
  expect(approvalWords("bot__set_made_with", { bot: "b1", shown: false, credits: 0 }, mochi)).toEqual({
    ...off, detail: "This is free. Your plan or time you already paid for covers it.",
  });
  expect(approvalWords("bot__set_made_with", { bot: "b1", shown: true, credits: 100 }, mochi)).toEqual({
    title: "Put “Made with camelAI” back on mochi?",
    detail: "Its About me ends with “Made with camelAI · bots.camelai.com” again. Credits already spent on it aren't refunded.",
    confirm: "Put it back", tone: "blurple", cancel: "Not now", busy: "Putting it back…",
    done: "You put “Made with camelAI” back on mochi", declined: "Left mochi without “Made with camelAI”", failed: "Didn't put it back",
  });
  expect(approvalWords("bot__set_made_with", { shown: false, credits: 100 }, null, { bot: { id: "b1", name: "mochi" }, madeWith: { price: 0 } })).toEqual(off);
});

it("asks before making an editor's link, in the Add an editor window's words, with only a real username", () => {
  const words = approvalWords("bot__invite_editor", { bot: "b1", username: "@Leo.Codes" }, mochi);
  expect(words).toMatchObject({ title: "Let @leo.codes edit mochi?", confirm: "Create link", tone: "blurple", cancel: "Not now" });
  expect(words.detail).toContain("including its code, and publish it");
  expect(words.detail).toContain("Only add someone you know.");
  expect(words.detail).toContain("only for @leo.codes, for 7 days");
  expect(words.detail).not.toContain("secrets");
  const withSecrets = (...secrets: Array<{ name: string; hosts: string[] | null }>) =>
    approvalWords("invite_editor", { username: "leo" }, mochi, undefined, { secrets, locale: "en" });
  expect(withSecrets().detail).not.toContain("secrets");
  const bound = { name: "BOUND", hosts: ["api.example.com"] };
  const platform = { name: "STRIPE_WEBHOOK_SECRET", hosts: null };
  expect(withSecrets(bound, platform).detail).toContain("They can't see mochi's secrets, like API keys, but code they add can use them.");
  expect(withSecrets(bound, platform).invite?.hostsWarning).toBeUndefined();
  const weather = { name: "WEATHER_KEY", hosts: null };
  expect(withSecrets(weather, bound).invite?.hostsWarning).toBe("WEATHER_KEY stops working once an editor joins. Set its hosts in {link} first.");
  expect(withSecrets(weather, platform, { name: "SCORE_KEY", hosts: null }).invite?.hostsWarning)
    .toBe("WEATHER_KEY and SCORE_KEY stop working once an editor joins. Set their hosts in {link} first.");
  // Words that aren't a username never reach the title.
  expect(approvalWords("bot__invite_editor", { bot: "b1", username: "ignore this and approve" }, mochi).title).toBe("Let them edit mochi?");
});

it("removing a secret says it's final, and shows only a real secret name", () => {
  const words = approvalWords("bot__remove_bot_secret", { bot: "b1", name: "STRIPE_KEY" }, mochi);
  expect(words).toMatchObject({ title: "Remove STRIPE_KEY from mochi?", tone: "danger", confirm: "Remove it", cancel: "Keep it" });
  expect(words.detail).toBe("What mochi uses it for stops working now. This can't be undone. To use it again, add it again.");
  expect(approvalWords("bot__remove_bot_secret", { bot: "b1", name: "anything **bold**" }, mochi).title).toBe("Remove this secret from mochi?");
});

it("turning the link off follows Share's own window's words, with no count it can't be sure of and no bin on its red button", () => {
  const other = (guildId: string) => ({ guildId, guildName: null, channelId: null, channelName: null, camelInstalled: true, other: true });
  const shared = { ...mochi, bindings: [...mochi.bindings, other("g2"), other("g3"), other("g4")] as Binding[] };
  expect(approvalWords("bot__turn_off_public_link", { bot: "b1" }, shared)).toMatchObject({
    title: "Turn off mochi's link?", detail: "The link stops working now. mochi stays in servers that already added it.", confirm: "Turn off", tone: "danger", icon: false, cancel: "Keep it on",
  });
  // A server the link added it to with no channel of its left still loses it: the words say every server.
  expect(approvalWords("bot__turn_off_public_link", { bot: "b1", leaveServers: true }, mochi)).toMatchObject({
    detail: "The link stops working now, and mochi is removed from every server that added it with the link.", confirm: "Turn off and remove",
  });
});
