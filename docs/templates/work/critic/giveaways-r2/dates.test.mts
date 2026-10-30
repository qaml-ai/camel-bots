import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { readEnd } = await import(W + "/templates/lib/giveaways/start.ts");
test("dates", () => {
  const now = Date.parse("2026-10-29T20:15:00Z"); // a Thursday
  for (const zone of ["UTC", "America/New_York", "Asia/Tokyo"]) {
    for (const typed of ["tomorrow 6pm", "2026-12-01 18:00", "in 3 days", "friday 8pm", "fri 8pm", "2025-01-01 10:00", "yesterday 6pm", "400d", "in 400 days", "2027-12-01", "banana", "3", "30s", "90d", "60d", "1h 30m", "12/01 18:00", "1 Dec 6pm", "next friday", "6pm", "every friday 8pm", "now", "in 0 minutes", "10m", "noon", "today 1am", "2026-02-30 10:00", "25:00", "Dec 1"]) {
      const r = readEnd(typed, now, zone);
      console.log(zone.padEnd(17), JSON.stringify(typed).padEnd(22), "at" in r ? new Date(r.at).toISOString() + " (" + ((r.at - now) / 3_600_000).toFixed(2) + " h)" : "REFUSED: " + r.refused);
    }
  }
});
