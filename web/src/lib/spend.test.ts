import { describe, expect, it } from "vitest";
import { opsSpendSchema, type OpsSpend, type OpsSpendDay } from "@/api/types";
import { SPEND_KINDS, dollars, money, spendBars, spendNotes, spendTiles } from "./ops";

/** A day of the spend tool's rows: nothing spent unless said. */
const day = (patch: Partial<OpsSpendDay> & { day: string }): OpsSpendDay => ({
  camelrun_usd: 0, builder_usd: 0, previews_usd: 0, bots_usd: 0, profiler_usd: 0, team_usd: 0, other_usd: 0, over_usd: 0, ...patch,
});
const report = (rows: OpsSpendDay[], summary: Partial<OpsSpend["summary"]> = {}): OpsSpend => ({
  rows, people: [], bots: [],
  summary: {
    month: "2026-10", team_included: false, month_spent_usd: 312.4, cap_usd: 10_000, cap_share: 0.0312, daily_rate_usd: 45.5, rate_days: 7, days_left: 19.5,
    projected_month_usd: 1_199.65,
    window: { days: rows.length, camelrun_usd: 3, camelrun_days: 2, builder_usd: 1.2, previews_usd: 0.1, bots_usd: 0.5, profiler_usd: 0.02, team_usd: 0.3, other_usd: 0.88, over_usd: 0 },
    active_builders: 4, per_active_builder_usd: 0.325, bots_used: 5, per_bot_used_usd: 0.1,
    camelrun_known_from: "2025-10-13", builder_read_from: "2026-10-13", builder_rebuilt_from: "2026-10-05", builder_rebuilt: "done", ...summary,
  },
});

describe("spend", () => {
  it("money reads as dollars and cents; under a cent says so; unknown is a dash; whole dollars from $100", () => {
    expect([money(1234.5), money(0.004), money(0), money(null), money(undefined)]).toEqual(["$1,234.50", "under $0.01", "$0.00", "—", "—"]);
    expect([dollars(1350.4), dollars(99.5), dollars(null)]).toEqual(["$1,350", "$99.50", "—"]);
  });

  it("each day's parts by kind; the kinds shown are the ones spent on, not matched to anyone while a total is known, the team's only when apart", () => {
    const { bars, kinds, unknown } = spendBars(report([
      day({ day: "2026-10-11", camelrun_usd: null, builder_usd: 0.4, other_usd: null }),
      day({ day: "2026-10-12", camelrun_usd: 2, builder_usd: 0.5, previews_usd: 0.1, bots_usd: 0.3, team_usd: 0.2, other_usd: 0.9 }),
      day({ day: "2026-10-13", camelrun_usd: 0.4, builder_usd: 0.3, bots_usd: 0.2, other_usd: 0, over_usd: 0.1 }),
    ]));
    expect(kinds).toEqual(["builder_usd", "previews_usd", "bots_usd", "team_usd", "other_usd"]);
    expect(unknown).toBe(1);
    expect(bars.map((bar) => [bar.day, bar.total, bar.over])).toEqual([["2026-10-11", null, 0], ["2026-10-12", 2, 0], ["2026-10-13", 0.4, 0.1]]);
    // A known day's parts add up to its total, over aside.
    const known = bars[1];
    expect(Object.values(known.parts).reduce((sum, usd) => sum + usd, 0)).toBeCloseTo(known.total!, 9);
    // Nothing known: no "not matched to anyone" to show; the team counted in: no team part.
    expect(spendBars(report([day({ day: "2026-10-13", camelrun_usd: null, other_usd: null, bots_usd: 1 })])).kinds).toEqual(["bots_usd"]);
    // Every kind has a label and says what it counts.
    expect(SPEND_KINDS.every((kind) => kind.label && kind.definition)).toBe(true);
  });

  it("an older node's rows (no team or over) still parse and chart", () => {
    const parsed = opsSpendSchema.parse({
      rows: [{ day: "2026-10-13", camelrun_usd: 1, builder_usd: 0.5, previews_usd: 0, bots_usd: 0, profiler_usd: 0, other_usd: 0.5 }],
      summary: { month: "2026-10", window: { days: 1, camelrun_usd: 1, camelrun_days: 1, builder_usd: 0.5, previews_usd: 0, bots_usd: 0, profiler_usd: 0, other_usd: 0.5 } },
    });
    expect(spendBars(parsed).bars[0].parts.team_usd).toBe(0);
    expect(spendNotes(parsed)).toEqual([]);
    expect(spendTiles(parsed).map((tile) => tile.value)).toEqual(["—", "$1.00", "—", "—"]);
  });

  it("says plainly what the days can't: before the meter, before camel-builder was read (rebuilt, being rebuilt, or not yet), and more counted than camelRun's", () => {
    const rows = [
      day({ day: "2026-10-11", camelrun_usd: null, other_usd: null }),
      day({ day: "2026-10-12", camelrun_usd: 1, other_usd: 1 }),
      day({ day: "2026-10-13", camelrun_usd: 0.4, builder_usd: 0.5, other_usd: 0, over_usd: 0.1 }),
    ];
    expect(spendNotes(report(rows, { camelrun_known_from: "2026-10-12" }))).toEqual([
      "camelRun's daily total starts on Oct 12: before then, only what we counted ourselves shows.",
      "Before Oct 13, camel-builder's spend is rebuilt from its chat history, which leaves out summaries of long chats and voice notes, so it may read a little low.",
      "On Oct 13 we counted $0.10 more than camelRun did (a reply that ran past midnight, or a price estimate), so nothing shows as not matched to anyone there.",
    ]);
    expect(spendNotes(report(rows.slice(1, 2), { builder_rebuilt: "running" }))).toEqual([
      "Before Oct 13 we only know the daily total: camel-builder's part is being rebuilt from its chat history, and shows as not matched to anyone until then.",
    ]);
    expect(spendNotes(report(rows.slice(0, 1), { camelrun_known_from: null, builder_rebuilt: "not_started" }))).toEqual([
      "camelRun's daily total hasn't been read yet (it is read every 5 minutes): for now, only what we counted ourselves shows.",
      "Before Oct 13, camel-builder's spend will be rebuilt from its chat history: it shows here once that's done.",
    ]);
    // The window all after camel-builder was read, everything known: nothing to say.
    expect(spendNotes(report([day({ day: "2026-10-13", camelrun_usd: 1, other_usd: 1 })]))).toEqual([]);
  });

  it("the tiles: the month at its pace against the cap, the days' total and how much is matched, per active builder and per bot used", () => {
    const tiles = spendTiles(report([day({ day: "2026-10-13", camelrun_usd: 3, other_usd: 3 })]));
    expect(tiles.map((tile) => [tile.key, tile.label, tile.value])).toEqual([
      ["projected", "This month, at this pace", "$1,200"], ["window", "Today so far", "$3.00"], ["builder", "Per active builder", "$0.33"], ["bot", "Per bot used", "$0.10"],
    ]);
    expect(tiles[0].sub).toBe("$312 so far of the $10,000 cap · $45.50 a day, the last 7 days");
    expect(tiles[0].share).toBeCloseTo(0.119965, 6);
    expect(tiles[1].sub).toBe("$2.12 matched to what it went to · $0.88 not matched to anyone");
    expect([tiles[2].sub, tiles[3].sub]).toEqual(["camel-builder and test runs, 4 people messaged it, team accounts left out", "bots' own AI, 5 bots in use, team accounts left out"]);
    // The team counted in; no full day of the meter yet (the month's pace so far); no cap known.
    const early = spendTiles(report([], { team_included: true, rate_days: 0, daily_rate_usd: 20, cap_usd: null, active_builders: 1, bots_used: 1 }));
    expect(early[0].sub).toBe("$312 so far · $20.00 a day so far");
    expect(early[0].share).toBeNull();
    expect(early[2].sub).toBe("camel-builder and test runs, 1 person messaged it");
  });
});
