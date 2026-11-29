// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { Api } from "@/api/contract";
import type { BotConfigView, ConfigOption, TestSetting } from "@shared/bot-config";
vi.mock("@/api", async () => ({ ...(await import("@/api/types")), api: {} }));
vi.mock("@/i18n", async () => {
  const real = await vi.importActual<typeof import("@/i18n")>("@/i18n");
  return { ...real, useI18n: () => ({ locale: "en", t: (message: string, values?: Record<string, string | number>) => real.formatMessage(message, values), number: (value: number) => new Intl.NumberFormat("en").format(value) }) };
});
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
import { renderWithClient } from "@/test/render";
import { keys } from "@/api/queries";
import { durationText, valueText } from "./config-pickers";
import { stillOffered, TestSettingChoices } from "./test-settings";

let api: Api;
const GREETING = "Welcome to the Tavern, {user}! Grab a seat by the fire, read #rules before you post, then say hi in #introductions and pick your roles in #roles. Have fun!";
async function loadApi(search = "?mock=first-publish&fast") {
  vi.resetModules();
  const stored = new Map<string, string>();
  const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => { stored.set(key, value); }, removeItem: (key: string) => { stored.delete(key); } };
  vi.stubGlobal("window", { location: { origin: "http://localhost:5178", search }, sessionStorage: storage, localStorage: storage });
  ({ mockApi: api } = await import("@/api/mock/index"));
}
beforeEach(() => loadApi());
afterEach(() => vi.unstubAllGlobals());

const html = (element: ReactElement, client = new QueryClient()) =>
  renderToStaticMarkup(createElement(QueryClientProvider, { client }, element)).replaceAll("&#x27;", "'");
const WORDS = { on: "On", off: "Off", empty: "Empty", locale: "en" };

test("a duration in words, to the window's measure (its two largest units), singular or plural, in the person's language", () => {
  expect(durationText(60_000, "en")).toBe("1 minute");
  expect(durationText(86_400_000, "en")).toBe("1 day");
  expect(durationText(30_000, "en")).toBe("30 seconds");
  expect(durationText(9_000_000, "en")).toBe("2 hours, 30 minutes");
  // Its two largest units, as the field reads "1d 5m": the hours between are none.
  expect(durationText(86_400_000 + 300_000, "en")).toBe("1 day, 5 minutes");
  expect(durationText(2 * 604_800_000, "en")).toBe("2 weeks");
  expect(durationText(0, "en")).toBe("0 seconds");
  expect(durationText(250, "en")).toBe("250 milliseconds");
  expect(durationText(60_000, "es")).toBe("1 minuto");
  expect(durationText(120_000, "fr")).toBe("2 minutes");
  expect(durationText(86_400_000, "de")).toBe("1 Tag");
  expect(durationText(60_000, "ja")).toBe("1 分");
});

test("a value reads as the Configuration window shows it: a choice's label, On or Off, a zone's name; a duration in words", () => {
  const duration: ConfigOption = { type: "duration", label: "Every", default: 86_400_000 };
  // The window's field reads "1m": a line says it in words, never to be read as a month.
  expect(valueText(duration, 60_000, WORDS)).toBe("1 minute");
  expect(valueText(duration, 86_400_000, WORDS)).toBe("1 day");
  expect(valueText(duration, 9_000_000, WORDS)).toBe("2 hours, 30 minutes");
  expect(valueText({ type: "number", label: "Cooldown", default: 30 }, 0, WORDS)).toBe("0");
  expect(valueText({ type: "number", label: "Cooldown", default: 30 }, 2.5, WORDS)).toBe("2.5");
  const tone: ConfigOption = { type: "select", label: "Tone", default: "friendly", choices: [{ label: "Friendly", value: "friendly" }, { label: "Formal", value: "formal" }] };
  expect(valueText(tone, "formal", WORDS)).toBe("Formal");
  // A choice the declaration no longer has: its value, rather than nothing.
  expect(valueText(tone, "pirate", WORDS)).toBe("pirate");
  expect(valueText({ type: "boolean", label: "On", default: false }, true, WORDS)).toBe("On");
  expect(valueText({ type: "boolean", label: "On", default: true }, false, WORDS)).toBe("Off");
  expect(valueText({ type: "timezone", label: "Zone", default: "UTC" }, "Europe/London", WORDS)).toBe("Europe/London");
  const text: ConfigOption = { type: "text", label: "Welcome", default: "Hello!", multiline: true };
  expect(valueText(text, "Welcome!\nRead #rules.", WORDS)).toBe("Welcome!\nRead #rules.");
  expect(valueText(text, "", WORDS)).toBe("Empty");
  expect(valueText(text, "  ", WORDS)).toBe("Empty");
});

const welcome: TestSetting = { key: "welcome", field: { type: "text", label: "Welcome message", default: "Hello!" }, value: "Welcome to the Tavern!", live: "Hello!" };
const every: TestSetting = { key: "rulesEvery", field: { type: "duration", label: "Rules reminder every", default: 86_400_000 }, value: 60_000, live: 86_400_000 };
const cooldown: TestSetting = { key: "cooldown", field: { type: "number", label: "Cooldown (seconds)", default: 30 }, value: 0, live: 30 };

test("only what is still offered is chosen, in the offer's order", () => {
  expect(stillOffered([], [welcome, every])).toEqual([]);
  expect(stillOffered(["cooldown", "welcome"], [welcome, every, cooldown])).toEqual(["welcome", "cooldown"]);
  // Read again, the offer lost one: it isn't copied.
  expect(stillOffered(["cooldown", "welcome"], [every, cooldown])).toEqual(["cooldown"]);
});

test("the check boxes: none checked, each with its test value and, quieter, the default it replaces or what is live now", () => {
  const offer = html(createElement(TestSettingChoices, { settings: [welcome, every, cooldown], value: [], onChange: () => {}, replaces: "default", "aria-labelledby": "offer" }));
  expect(offer).toContain('role="group" class="dc-checks');
  expect(offer).toContain('aria-labelledby="offer"');
  expect(offer.match(/type="checkbox"/g)).toHaveLength(3);
  expect(offer).not.toContain("checked");
  expect(offer).toMatch(/Welcome message<\/span>.*Welcome to the Tavern!.*Default: Hello!/);
  expect(offer).toMatch(/Rules reminder every<\/span>.*>1 minute<.*Default: 1 day/);
  expect(offer).toMatch(/Cooldown \(seconds\)<\/span>.*>0<.*Default: 30/);
  // One line each, cut with "…" where it doesn't fit.
  expect(offer).toContain('class="block truncate text-dc-text');
  // Chosen, a box is checked; in a window, boxed as Discord's modals draw them, with what the live bot uses now.
  const review = html(createElement(TestSettingChoices, { settings: [welcome, cooldown], value: ["cooldown"], onChange: () => {}, replaces: "live", variant: "boxed" }));
  expect(review).toContain("dc-checks is-boxed");
  expect(review.match(/checked=""/g)).toHaveLength(1);
  expect(review).toContain("Live now: Hello!");
  expect(review).not.toContain("Default:");
});

test("the mock offers penny's test settings at its first publish, then in Configuration, and copies only what is chosen", async () => {
  // Never published: the changes offer the three that differ, in their order, against the defaults. Not its tone (left
  // as it was) nor its welcome channel (a channel has no bot-wide value).
  const first = await api.changes("bot_penny");
  expect(first.testSettings.map(setting => setting.key)).toEqual(["welcome", "rulesEvery", "cooldown"]);
  expect(first.testSettings.map(setting => setting.live)).toEqual(["Hello!", 86_400_000, 30]);
  expect(await api.testSettings("bot_penny")).toEqual([]);
  await expect(api.copyTestSettings("bot_penny", [{ key: "welcome", value: GREETING }])).rejects.toMatchObject({ status: 409, code: "not_published" });
  // Another bot, already live, has none to offer at a publish.
  expect((await api.changes("bot_mochi")).testSettings).toEqual([]);

  // Published without choosing: the live bot is at its defaults, and Configuration offers all three.
  await api.release("bot_penny");
  expect((await api.botConfig("bot_penny")).values.welcome).toBe("Hello!");
  expect((await api.changes("bot_penny")).testSettings).toEqual([]);
  expect((await api.testSettings("bot_penny")).map(setting => setting.key)).toEqual(["welcome", "rulesEvery", "cooldown"]);

  // A test value set back to the live one isn't offered.
  const test = await api.botConfig("bot_penny", true);
  await api.setBotConfig("bot_penny", { values: { tone: "friendly" }, revision: test.revision, schemaVersion: test.schemaVersion }, true);
  expect((await api.testSettings("bot_penny")).map(setting => setting.key)).toEqual(["welcome", "rulesEvery", "cooldown"]);
  // A value other than the one offered (changed since it was seen) is refused, and nothing is copied.
  await expect(api.copyTestSettings("bot_penny", [{ key: "welcome", value: "An older greeting" }])).rejects.toMatchObject({ status: 409, code: "config_conflict" });
  expect((await api.botConfig("bot_penny")).values.welcome).toBe("Hello!");
  // Copying the greeting as it was seen changes it and nothing else.
  const after: BotConfigView = await api.copyTestSettings("bot_penny", [{ key: "welcome", value: GREETING }]);
  expect(after.guild).toBeNull();
  expect(after.values).toMatchObject({ welcome: GREETING, rulesEvery: 86_400_000, cooldown: 30 });
  expect(Object.keys(after.overrides)).toEqual(["welcome"]);
  expect((await api.testSettings("bot_penny")).map(setting => setting.key)).toEqual(["rulesEvery", "cooldown"]);
  // A key no longer offered (copied already) is refused, and nothing is copied.
  await expect(api.copyTestSettings("bot_penny", [{ key: "welcome", value: GREETING }, { key: "cooldown", value: 0 }])).rejects.toMatchObject({ status: 409, code: "config_conflict" });
  expect((await api.botConfig("bot_penny")).values.cooldown).toBe(30);
  // Its test data reset, its test settings go with it.
  await api.resetPreview("bot_penny");
  expect(await api.testSettings("bot_penny")).toEqual([]);
});

test("Configuration's live window says how many settings from testing aren't live, with Review; never over test values", async () => {
  const { ConfigSettings } = await import("./config");
  await api.release("bot_penny");
  const live = await api.botConfig("bot_penny");
  const offer = await api.testSettings("bot_penny");
  const bot = (released: number | null, draftChanged = false) => ({ id: "bot_penny", releasedVersion: released, draftChanged }) as Parameters<typeof ConfigSettings>[0]["bot"];
  const window = (settings: TestSetting[], released: number | null = 1, test = live) => {
    const client = new QueryClient();
    client.setQueryData(keys.config("bot_penny", false), live);
    client.setQueryData(keys.config("bot_penny", true), test);
    client.setQueryData(keys.testSettings("bot_penny"), settings);
    return html(createElement(ConfigSettings, { bot: bot(released), startOnDraft: released === null, onFocusLost: () => {} }), client);
  };
  const three = window(offer);
  expect(three).toMatch(/<span id="config-test-settings-bot_penny">3 test settings aren't live\.<\/span><button type="button"[^>]*aria-describedby="config-test-settings-bot_penny"[^>]*>Review<\/button>/);
  // Under the line saying where the values apply.
  expect(three).toMatch(/Used in DMs and in servers, unless a server changes it\. Saved changes apply right away\.<\/p><p[^>]*>.*test settings aren't live/);
  expect(window(offer.slice(0, 1))).toContain("1 test setting isn't live.");
  // All live: no line.
  expect(window([])).not.toContain("live.</span>");
  // Never published: test values, no offer, and the window says what publishing does.
  const testing = window(offer, null);
  expect(testing).not.toContain("aren't live");
  expect(testing).toContain("These are only for testing. When you publish, you can choose which ones to use live.");
});

test("every web publish of the saved code goes through one release-then-copy: the release stands whatever the copy does", async () => {
  // This test's own modules (loadApi reset them): the page's api, stubbed, and the toasts it says.
  const { api: stub } = await import("@/api");
  const { toast } = await import("sonner");
  const { releaseAndCopy, copiedWords } = await import("./test-settings");
  const calls: string[] = [];
  const version = { version: 2 } as Awaited<ReturnType<Api["release"]>>;
  Object.assign(stub, {
    release: async (id: string, at?: number) => { calls.push(`release ${id} ${at ?? "draft"}`); return version; },
    copyTestSettings: async (id: string, copy: Array<{ key: string; value: unknown }>) => { calls.push(`copy ${id} ${copy.map(({ key, value }) => `${key}=${String(value)}`).join(",")}`); return {}; },
  });
  // Nothing chosen: a plain release, and nothing said.
  expect(await releaseAndCopy({ id: "bot_penny" }, [])).toEqual({ released: version, copied: 0, refused: false });
  expect(calls).toEqual(["release bot_penny draft"]);
  // Chosen: released first, then copied with the values seen. It says nothing itself: one toast a press, the caller's
  // (its own publish toast's line, `copiedWords`).
  expect(await releaseAndCopy({ id: "bot_penny" }, [{ key: "welcome", value: "Hi" }, { key: "cooldown", value: 0 }])).toEqual({ released: version, copied: 2, refused: false });
  expect(calls.slice(1)).toEqual(["release bot_penny draft", "copy bot_penny welcome=Hi,cooldown=0"]);
  expect(toast.success).not.toHaveBeenCalled();
  expect(copiedWords(2)).toBe("2 test settings are live too.");
  expect(copiedWords(1)).toBe("1 test setting is live too.");
  // The copy refused: still published, and its warning is the one toast (20 seconds, with Open Settings).
  Object.assign(stub, { copyTestSettings: async () => { throw new Error("config_conflict"); } });
  const openSettings = vi.fn();
  expect(await releaseAndCopy({ id: "bot_penny" }, [{ key: "welcome", value: "Hi" }], { openSettings })).toEqual({ released: version, copied: 0, refused: true });
  expect(toast.warning).toHaveBeenLastCalledWith("Published, but your test settings didn't go live.", { id: "test-settings-bot_penny", duration: 20_000, action: { label: "Open Settings", onClick: openSettings } });
  expect(toast.success).not.toHaveBeenCalled();
  // The release refused: nothing is copied, and its own error goes to whoever asked.
  calls.length = 0;
  Object.assign(stub, { release: async () => { throw new Error("draft_invalid"); } });
  await expect(releaseAndCopy({ id: "bot_penny" }, [{ key: "welcome", value: "Hi" }])).rejects.toThrow("draft_invalid");
  expect(calls).toEqual([]);
});

test("a card shows the first 4 settings, then Show N more; a window shows them all", async () => {
  const many = Array.from({ length: 7 }, (_, at): TestSetting => ({ key: `n${at}`, field: { type: "number", label: `Setting ${at + 1}`, default: 0 }, value: at + 1, live: 0 }));
  const card = html(createElement(TestSettingChoices, { settings: many, value: [], onChange: () => {}, replaces: "default" }));
  expect(card.match(/type="checkbox"/g)).toHaveLength(4);
  expect(card).toContain(">Show 3 more</button>");
  expect(html(createElement(TestSettingChoices, { settings: many.slice(0, 5), value: [], onChange: () => {}, replaces: "default" }))).toContain(">Show 1 more</button>");
  // Four fit as they are.
  expect(html(createElement(TestSettingChoices, { settings: many.slice(0, 4), value: [], onChange: () => {}, replaces: "default" }))).not.toContain("more</button>");
  const window = html(createElement(TestSettingChoices, { settings: many, value: [], onChange: () => {}, replaces: "live", variant: "boxed" }));
  expect(window.match(/type="checkbox"/g)).toHaveLength(7);
  expect(window).not.toContain("more</button>");
});

test("the offer's words: a label over the boxes, not a second question over the card's buttons, naming the bot", async () => {
  const { TestSettingsOffer } = await import("./test-settings");
  const offer = html(createElement(TestSettingsOffer, { bot: { id: "bot_penny", name: "penny" }, settings: [welcome], size: "card" }));
  expect(offer).toMatch(/<p id="[^"]+-title" class="text-sm font-semibold text-dc-strong">Your test settings<\/p>/);
  expect(offer).toContain("You changed these while testing. Choose any to keep when @penny goes live. The rest start at their defaults.");
  expect(offer).not.toContain("?</p>");
  // A text value: up to 2 lines (3 on a touch screen), cut with "…".
  expect(offer).toContain("line-clamp-2 pointer-coarse:line-clamp-3");
});

test("in a window, the offer is its check boxes alone (the line is the window's text), named, and at most `max` ticked", async () => {
  const { TestSettingsOffer } = await import("./test-settings");
  const window = html(createElement(TestSettingsOffer, { bot: { id: "bot_penny", name: "penny" }, settings: [welcome, every, cooldown], size: "window" }));
  expect(window).toContain('aria-label="Your test settings"');
  expect(window).not.toContain("You changed these while testing");
  expect(window).not.toContain(">Your test settings</p>");
  // An install link's 20: once that many are ticked the others are off, and over the boxes it says so when more are offered.
  const many = Array.from({ length: 3 }, (_, at): TestSetting => ({ key: `n${at}`, field: { type: "number", label: `Setting ${at + 1}`, default: 0 }, value: at + 1, live: 0 }));
  const capped = html(createElement(TestSettingChoices, { settings: many, value: ["n0", "n1"], onChange: () => {}, replaces: "default", variant: "boxed", max: 2 }));
  expect(capped).toContain(">Up to 2.</p>");
  expect(capped.match(/disabled=""/g)).toHaveLength(1);
});

test("each row's description: its value, then what it replaces, the second a line of its own under Show all", () => {
  const row = html(createElement(TestSettingChoices, { settings: [every], value: [], onChange: () => {}, replaces: "default" }));
  const described = /aria-describedby="([^"]+)"/.exec(row)![1]!.split(" ");
  expect(described).toHaveLength(2);
  expect(described[0]).toMatch(/-note$/);
  expect(row).toContain(`id="${described[1]}" aria-hidden="true"`);
  expect(row).toMatch(/>1 minute<.*Default: 1 day/);
});

test("ticks carried into a window that takes fewer show only what it sends", async () => {
  const { setTicks, TestSettingsOffer } = await import("./test-settings");
  setTicks("bot_penny", ["welcome", "rulesEvery", "cooldown"]);
  const window = html(createElement(TestSettingsOffer, { bot: { id: "bot_penny", name: "penny" }, settings: [welcome, every, cooldown], size: "window", max: 2 }));
  // The first 2 in the offer's order, as the link carries them; the third is off, as any past the cap.
  expect(window.match(/checked=""/g)).toHaveLength(2);
  expect(window.match(/disabled=""/g)).toHaveLength(1);
  setTicks("bot_penny", []);
});

test("a saved setting has the offer read again: the card's changes and Configuration's line", async () => {
  const { refreshOffers } = await import("./test-settings");
  const client = new QueryClient();
  const changes = [...keys.bot("bot_penny"), "changes", "2026-11-23T10:00:00Z"] as const;
  client.setQueryData(changes, { testSettings: [] });
  client.setQueryData(keys.testSettings("bot_penny"), []);
  client.setQueryData([...keys.bot("bot_mochi"), "changes", "x"], { testSettings: [] });
  refreshOffers(client, "bot_penny");
  expect(client.getQueryState(changes)?.isInvalidated).toBe(true);
  expect(client.getQueryState(keys.testSettings("bot_penny"))?.isInvalidated).toBe(true);
  // Another bot's are left alone.
  expect(client.getQueryState([...keys.bot("bot_mochi"), "changes", "x"])?.isInvalidated).toBe(false);
});

test("the ticks stay while the copy runs, and go once it's done, copied or refused", async () => {
  const { api: stub } = await import("@/api");
  const { releaseAndCopy, setTicks, useTicks } = await import("./test-settings");
  let during: string[] = [];
  const read = () => {
    let seen: readonly string[] = [];
    function Probe() { seen = useTicks("bot_penny")[0]; return null; }
    renderToStaticMarkup(createElement(Probe));
    return [...seen];
  };
  Object.assign(stub, {
    release: async () => ({ version: 2 }),
    copyTestSettings: async () => { during = read(); return {}; },
  });
  setTicks("bot_penny", ["welcome"]);
  await releaseAndCopy({ id: "bot_penny" }, [{ key: "welcome", value: "Hi" }]);
  expect(during).toEqual(["welcome"]);
  expect(read()).toEqual([]);
  setTicks("bot_penny", ["welcome"]);
  Object.assign(stub, { copyTestSettings: async () => { during = read(); throw new Error("config_conflict"); } });
  await releaseAndCopy({ id: "bot_penny" }, [{ key: "welcome", value: "Hi" }]);
  expect(during).toEqual(["welcome"]);
  expect(read()).toEqual([]);
});

test("install prefetches the first publish checks and runs go synchronously when there is nothing to offer", async () => {
  const bot = await api.bot("bot_penny");
  const { api: stub } = await import("@/api");
  const { useInstallOffer } = await import("./test-settings");
  const nextSteps = vi.fn(async () => ({ needsChannel: false }));
  const changes = vi.fn(async () => ({ testSettings: [] }));
  Object.assign(stub, { nextSteps, changes });
  // loadApi gave the mock API its own storage. Mount the hook in the browser window.
  vi.unstubAllGlobals();
  const go = vi.fn(async () => {});
  function Probe() {
    const offer = useInstallOffer(bot);
    return <button disabled={!offer.readyWithoutDialog} onClick={() => offer.open({ title: "Install?", action: "Install", go })}>Install</button>;
  }
  const client = new QueryClient();
  const fetchQuery = vi.spyOn(client, "fetchQuery");
  const button = renderWithClient(<Probe />, client).querySelector("button")!;
  expect(button.disabled).toBe(true);
  expect(changes).not.toHaveBeenCalled();
  await vi.waitFor(() => expect(button.disabled).toBe(false));
  expect(nextSteps).toHaveBeenCalledExactlyOnceWith(bot.id);
  expect(changes).toHaveBeenCalledExactlyOnceWith(bot.id);

  button.click();
  expect(go).toHaveBeenCalledExactlyOnceWith([]);
  expect(fetchQuery).not.toHaveBeenCalled();
  expect(nextSteps).toHaveBeenCalledTimes(1);
  expect(changes).toHaveBeenCalledTimes(1);
});
