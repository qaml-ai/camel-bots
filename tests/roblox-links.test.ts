// The links people make on camel's Roblox page (src/app/roblox-links.ts, migrations/139): one per Discord user,
// replaced by a new link and gone once unlinked.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { RobloxLinks } from "../src/app/roblox-links.ts";
import { testDatabase } from "./discord/pg.ts";

const pg = await testDatabase();
after(() => pg?.close());
const skip = !pg && "TEST_DATABASE_URL is not set";

test("a link is one per Discord user: set, replaced, read and removed", { skip }, async () => {
  const links = new RobloxLinks(pg!.db);
  assert.equal(await links.get("300000000000000001"), null);
  const first = await links.set("300000000000000001", { id: 156, name: "builderman", displayName: "Builder" }, "profile");
  assert.deepEqual({ ...first, linkedAt: "" }, { id: 156, name: "builderman", displayName: "Builder", via: "profile", linkedAt: "" });
  // Roblox ids pass 2^31: kept whole.
  await links.set("300000000000000001", { id: 9_007_199_254, name: "newname", displayName: "New" }, "oauth");
  assert.deepEqual({ ...(await links.get("300000000000000001"))!, linkedAt: "" }, { id: 9_007_199_254, name: "newname", displayName: "New", via: "oauth", linkedAt: "" });
  assert.equal(await links.remove("300000000000000001"), true);
  assert.equal(await links.remove("300000000000000001"), false);
  assert.equal(await links.get("300000000000000001"), null);
});
