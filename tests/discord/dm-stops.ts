import { AppDmStops } from "../../src/discord/dm-stops.ts";
import type { Db } from "../../src/db.ts";

export async function resumeDmStop(db: Db, app = "camel") {
  return new AppDmStops(db, app).resume("test complete", { by: "test operator", via: "ops-api" });
}
