// Part 2/3 of recorded page replay tests split from pages-replay.test.ts.
import { REPLAY_NAMES } from "./pages-replay";
import { registerPagesReplayLifecycle, registerPagesReplaySuite } from "./pages-replay-suite";

registerPagesReplayLifecycle();
registerPagesReplaySuite(REPLAY_NAMES.slice(Math.ceil(REPLAY_NAMES.length / 3), Math.ceil((2 * REPLAY_NAMES.length) / 3)));
