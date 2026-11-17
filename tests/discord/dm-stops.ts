import { mock } from "node:test";
import { AppDmStops } from "../../src/discord/dm-stops.ts";
import type { Db } from "../../src/db.ts";

/** End the database stop and advance this node's cache past its ten-second window. */
export async function expireDmStop(db: Db, app = "camel") {
  await db.query("update app_dm_stops set until = now() - interval '1 second' where app = $1", [app]);
  const real = Date.now;
  const clock = mock.method(Date, "now", () => real() + 10_001);
  try { await new AppDmStops(db, app).check(); }
  finally { clock.mock.restore(); }
}
