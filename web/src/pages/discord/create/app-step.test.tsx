import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { CAMEL_BOT, meSchema } from "@/api/types";
import { KINDS } from "@/lib/create-flow";
import { AppCards, AppStep } from "./app-step";
import { CompareDialog, compareGroups } from "./compare-dialog";

vi.mock("@/api/queries", () => ({ useCamelBot: () => CAMEL_BOT }));
vi.mock("@/i18n", () => {
  const format = (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
  return { translate: format, useI18n: () => ({ locale: "en", t: format }), T: ({ source }: { source: string }) => format(source) };
});
// Render the open dialog in place. Its portal needs a browser.
vi.mock("@/components/ui/dialog", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/components/ui/dialog")>(),
  DialogContent: ({ children }: { children: ReactNode }) => children,
}));

const look = { emoji: "🧠", color: "#000" };
const who = { name: "brainy", appName: "Brainy", camel: CAMEL_BOT, look, camelLook: look };
const rules = CAMEL_APP_RULES;
const text = (html: string) => html.replace(/<[^>]+>/g, "\n").replace(/&#x27;/g, "'").split("\n").map((line) => line.trim()).filter(Boolean);

it("each card shows its headline, then picture, command and DM facts, then its limits or setup", () => {
  const html = renderToStaticMarkup(
    <AppCards app="camel" onApp={() => {}} name="brainy" appName="Brainy" camelName="Camel Test" command="trivia" connected={null} />,
  );
  const cards = html.split(/<label\b[^>]*>/).slice(1).map(text);
  expect(cards).toEqual([
    [
      "Camel's app", "Recommended", "Ready now. Nothing to set up.",
      "Its own name and picture in your servers",
      "Commands look like", "/brainy trivia",
      "Shows as Camel Test in DMs",
      "Safety limits", "No welcome DMs. Only DMs you, server owners and people who use it.", `Up to ${rules.kickBanPerHour} kicks or bans an hour`,
    ],
    [
      "Your own app", "Fully yours, with no extra limits.",
      "Its own name and picture everywhere",
      "Commands look like", "/trivia",
      "Shows as Brainy in DMs",
      "About 5 minutes to set up", "We walk you through it on Discord's site.",
    ],
  ]);
});

it("a connected app: the setup box says its Discord name, and DMs the name it will have (the draft name, applied at Create)", () => {
  const html = renderToStaticMarkup(
    <AppStep app="own" onApp={() => {}} name="brainy" appName="Brainy" look={look} emoji="🧠"
      connected="Marble" kind={KINDS.trivia} me={meSchema.parse({ id: "u1", name: "Rowan" })} nav={null} />,
  );
  const labels = [...html.matchAll(/<label\b[^>]*>(.*?)<\/label>/gs)];
  expect(text(labels[1][1]).slice(-2)).toEqual(["Shows as Brainy in DMs", "Connected: Marble"]);
});

it("the comparison shows setup and safety first, with appearance and use behind More differences", () => {
  const groups = compareGroups(who, KINDS.trivia);
  expect(groups.map(({ label, rows }) => [label, rows.map(row => row.label)])).toEqual([
    ["Getting started", ["Setting it up"]],
    ["Safety limits", ["Who it can DM", "How many DMs", "Server invites in DMs", "Kicks and bans"]],
    ["How it shows up", ["Name and picture", "In DMs", "Adding it to a server"]],
    ["How people use it", ["Commands", "Talking to it", "Voice calls", "Letting others add it"]],
  ]);
  for (const { rows } of groups) {
    for (const row of rows) {
      expect(text(renderToStaticMarkup(<>{row.label}{row.camel}{row.own}</>)).join(" ")).not.toMatch(/token/i);
    }
  }
  const html = renderToStaticMarkup(
    <CompareDialog open app="camel" onChoose={() => {}} onOpenChange={() => {}} who={who} kind={KINDS.trivia} trigger={<button />} />,
  );
  expect([...html.matchAll(/<h3\b[^>]*>(.*?)<\/h3>/g)].map(match => text(match[1]).join(" "))).toEqual(["Getting started", "Safety limits"]);
  expect(text(html)).toContain("More differences (7)");
});

it("the four safety rows explain the rules using the same limits as the server", () => {
  const [, safety] = compareGroups(who, KINDS.trivia);
  expect(safety.note).toContain("If Discord ever blocks camelBot's DMs, DMs pause for every Camel bot until we fix it.");
  expect(safety.rows.map(row => [row.camel, row.own])).toEqual([
    [[null, `You, the server's owner, and people who used it in the last ${rules.dmUsedWithinDays} days. No welcome DMs. Using it means a command, a button or form, an @mention, a reply, a reaction or a DM to it. Starting a message with its name doesn't count.`], [null, "Anyone in its servers"]],
    [[null, `${rules.dmPerHour} an hour, ${rules.dmPerDay} a day. All your bots together: ${rules.ownerDmPerHour} an hour, ${rules.ownerDmPerDay} a day. All Camel bots together: ${rules.allDmsPerHour} an hour. DMs to you, and replies in DMs people start, don't count.`], [null, "No extra limit"]],
    [[null, "Only in DMs to you. Post them in a channel instead."], [null, "Allowed"]],
    [[null, `Up to ${rules.kickBanPerHour} an hour and ${rules.kickBanPerDay} a day, across all its servers`], [null, "No extra limit"]],
  ]);
});
