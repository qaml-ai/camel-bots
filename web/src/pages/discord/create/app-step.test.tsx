import { CAMEL_APP_RULES } from "@shared/camel-app-rules";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import { AppCards } from "./app-step";
import { compareRows } from "./compare-dialog";

vi.mock("@/api/queries", () => ({ useCamelBot: () => ({ name: "camelBot", tag: "camelBot#8972" }) }));
vi.mock("@/i18n", () => {
  const format = (key: string, values: Record<string, unknown> = {}) => key.replace(/\{(\w+)\}/g, (_, name: string) => String(values[name]));
  return { translate: format, useI18n: () => ({ locale: "en", t: format }), T: ({ source }: { source: string }) => format(source) };
});

const NOTE = "DMs only go to people who used your bot, and it can kick or ban up to 10 people an hour.";
const text = (html: string) => html.replace(/<[^>]+>/g, "\n").replace(/&#x27;/g, "'").split("\n").map((line) => line.trim()).filter(Boolean);

it("Camel's app's card ends with its limits in a quieter line; your own app's has a fifth fact: none of them", () => {
  const html = renderToStaticMarkup(<AppCards app="camel" onApp={() => {}} name="brainy" command="trivia" connected={null} />);
  const [, camel, own] = html.split("<label");
  // Under the four facts, in its own smaller line with an icon.
  expect(text(camel).slice(-2)).toEqual(["Post its link and anyone can add it", NOTE]);
  expect(camel).toMatch(/data-slot="camel-limits" class="[^"]*text-\[12px\][^"]*"><svg/);
  expect(text(own).slice(-2)).toEqual(["Anyone with its link can add it", "No Camel's app limits on DMs or kicks"]);
  expect(own).not.toContain("camel-limits");
});

it("See every difference: Camel's app's DM, invite and kick limits lead the rest, from the same numbers the server uses", () => {
  const who = { name: "brainy", appName: "Brainy", look: { emoji: "🧠", color: "#000" }, camelLook: { emoji: "🧠", color: "#000" }, camel: { name: "camelBot", tag: "camelBot#8972" } };
  const kind = { command: { name: "trivia" }, channel: "trivia", profile: { status: "" } };
  const rows = compareRows(who as never, kind as never);
  expect(rows.map((row) => row.label)).toEqual([
    "Who replies", "Its profile", "Letting others add it", "Setting it up",
    "DMs", "Invite links in DMs", "Kicks and bans",
    "Slash commands", "Talking to it", "Direct messages", "Adding it to a server", "Sharing a server with other Camel bots", "Voice calls",
  ]);
  const limits = rows.slice(4, 7).map((row) => [row.camel, row.own]);
  // Words only: nothing to picture.
  expect(limits.flat().map(([example]) => example)).toEqual([null, null, null, null, null, null]);
  expect(limits.map((cells) => cells.map(([, words]) => words))).toEqual([
    ["To you, the server's owner, and people who used the bot in the last 7 days. Up to 20 an hour.", "To anyone in your servers"],
    ["Not allowed", "Allowed"],
    ["Up to 10 an hour and 30 a day", "No extra limit"],
  ]);
  expect([CAMEL_APP_RULES.dmUsedWithinDays, CAMEL_APP_RULES.dmPerHour, CAMEL_APP_RULES.kickBanPerHour, CAMEL_APP_RULES.kickBanPerDay]).toEqual([7, 20, 10, 30]);
});
