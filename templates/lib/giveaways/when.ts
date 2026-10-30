// Reading the typed end time of `giveaway start`: core's typed-time parser (lib/core/when.ts, events.md §8.2), read in
// the server's zone. "30m", "2h", "3d", "1h 30m", "in 2 days", "tomorrow 6pm", "2026-12-01 18:00", "fri 8pm"; it
// answers a `When`, or an error ("past", "far", "month", "unknown"…) that `readEnd` in start.ts turns into its words.
export { parseWhen as readWhen } from "../core/index.ts";
