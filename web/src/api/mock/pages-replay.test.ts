// Part 1/3 of recorded page replay tests (parts 2 and 3 run in pages-replay-2.test.ts and pages-replay-3.test.ts).
import { expect, test } from "vitest";
import { loadRecording, REPLAY_NAMES, replayNamesOf } from "./pages-replay";
import { api, live, load, registerPagesReplayLifecycle, registerPagesReplaySuite } from "./pages-replay-suite";

registerPagesReplayLifecycle();

// The mock reads a recording only when its page set needs one, so `replay` picks each module's own by name alone.
test("puts every module's own recorded page on bot_mochi under `replay`", async () => {
  const own = (await Promise.all(REPLAY_NAMES.map(loadRecording))).filter(replay => replay.name === replay.module).map(replay => replay.name);
  expect(own.length).toBeGreaterThan(0);
  expect(replayNamesOf("replay")).toEqual(expect.arrayContaining(own));
  await load(null);
  expect((await api.botPages("bot_mochi", live)).map(page => page.id)).toEqual(expect.arrayContaining(own));
});

registerPagesReplaySuite(REPLAY_NAMES.slice(0, Math.ceil(REPLAY_NAMES.length / 3)));
