// Bot-storage help desk round-1 regression suite split from tests/templates-helpdesk-round1.test.ts for CI sharding.
import { registerHelpdeskRound1Lifecycle, registerHelpdeskRound1StorageSuite } from "./templates-helpdesk-round1-helpers.ts";

registerHelpdeskRound1Lifecycle();
registerHelpdeskRound1StorageSuite("bot");
