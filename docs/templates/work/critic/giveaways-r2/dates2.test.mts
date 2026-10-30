import { test } from "node:test";
const W = "/Users/illiana/Projects/camel-discord-bots/.claude/worktrees/agent-a2c125bb371661b22";
const { readEnd } = await import(W + "/templates/lib/giveaways/start.ts");
test("dates2", () => {
  const now = Date.parse("2026-10-29T20:15:00Z");
  for (const typed of ["3D", "2 HOURS", "1.5h", "90 min", "1w", "2 weeks", "1 week", "a week", "24h", "48 hours", "7d", "1 day", "in 2h", "in an hour", "an hour", "half an hour", "2h30m", "next week", "tomorrow", "in 1 minute", "1m", "59s", "2026-11-05", "Nov 5 6pm", "nov 5th at 6pm", "5pm EST", "tonight", "this friday 8pm", "2d 12h"]) {
    const r = readEnd(typed, now, "UTC");
    console.log(JSON.stringify(typed).padEnd(22), "at" in r ? new Date(r.at).toISOString() + " (" + ((r.at - now) / 3_600_000).toFixed(2) + " h)" : "REFUSED: " + r.refused);
  }
});
