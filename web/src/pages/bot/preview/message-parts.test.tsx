import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";
import type { MessageSelect } from "@/api";
import { ComponentsView } from "./message-parts";

vi.mock("@/i18n", async importOriginal => {
  const i18n = await importOriginal<typeof import("@/i18n")>();
  return { ...i18n, useI18n: () => ({ t: i18n.formatMessage }) };
});

const draw = (select: MessageSelect) => renderToStaticMarkup(<ComponentsView rows={[{ type: "row", components: [select] }]} onClick={() => {}} />);
const teams: MessageSelect["options"] = [
  { label: "Red", value: "red", emoji: "🔴" },
  { label: "Blue", value: "blue", emoji: "<:blue:123456789012345678>", default: true },
  { label: "Green", value: "green", default: true },
];

it("a message's select shows the choice it marks default, with its emoji, instead of its placeholder", () => {
  const html = draw({ type: "select", customId: "team", placeholder: "Pick a team", options: teams.slice(0, 2) });
  // The field: the emoji (a server's, as its picture), then the label. The placeholder only names it.
  expect(html).toContain('<span class="dc-field-icon"><img src="https://cdn.discordapp.com/emojis/123456789012345678.webp?size=48" alt=":blue:" aria-hidden="true"');
  expect(html).toContain("</span>Blue</span>");
  expect(html).not.toContain(">Pick a team<");
  expect(html).not.toMatch(/<button[^>]*disabled/);
});

it("with nothing marked default, the placeholder shows; a disabled select is greyed", () => {
  const html = draw({ type: "select", customId: "team", placeholder: "Pick a team", options: teams.slice(0, 1), disabled: true });
  expect(html).toContain(">Pick a team<");
  expect(html).toMatch(/<button[^>]*disabled/);
});

it("a select of several starts with its defaults ticked", () => {
  const html = draw({ type: "select", customId: "teams", placeholder: "Pick teams", options: teams, min: 1, max: 3 });
  expect(html).toContain("<span>Blue, Green</span>");
  expect(html).not.toContain(">Pick teams<");
});
