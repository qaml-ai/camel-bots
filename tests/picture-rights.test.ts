import assert from "node:assert/strict";
import { test } from "node:test";
import { GuildAccess } from "../src/api/guild-access.ts";

const G = "100000000000000001";

test("picture rights use blocked and closed page rules while keeping owner/editor membership", async () => {
  const state = { other: false, blocked: false, stranger: false, member: true, manages: true };
  const session = (user: string) => ({ id: user, user: { id: user, name: user, avatarUrl: null } });
  const access = new GuildAccess({
    db: { query: async (sql: string, values: string[]) => {
      if (sql.includes("select o.owner")) return { rows: [{ owner: "owner", ...state, per_server: false, version: 1,
        config: { enabled: { type: "boolean", label: "Enabled", scope: "guild", default: true } } }] };
      if (sql.includes("select b.guild")) return { rows: [{ id: G, name: "Server" }] };
      if (sql.includes("bot_collaborators")) return { rows: [{ owner: "owner", shared: true, collaborator: values[0] === "editor" }] };
      assert.fail(`Unexpected query: ${sql}`);
    } } as any,
    auth: { accessToken: async () => "test", discord: async () => state.member ? [{ id: G, permissions: state.manages ? "32" : "0" }] : [] } as any,
    targets: {} as any,
  });
  await access.pictureAccess(session("manager"), G, "pictures");
  state.other = true; state.blocked = true;
  await assert.rejects(access.pictureAccess(session("manager"), G, "pictures"), { code: "page_forbidden" });
  state.blocked = false;
  await access.pictureAccess(session("manager"), G, "pictures");
  state.other = false; state.stranger = true;
  assert.equal((await access.pageRights(session("manager"), "pictures", G)).closed, true);
  await assert.rejects(access.pictureAccess(session("manager"), G, "pictures"), { code: "page_forbidden" });
  for (const user of ["owner", "editor"]) {
    await access.pictureAccess(session(user), G, "pictures");
    state.member = false;
    await assert.rejects(access.pictureAccess(session(user), G, "pictures"), { code: "not_in_server" });
    state.member = true;
  }
  state.stranger = false; state.manages = false;
  await assert.rejects(access.pictureAccess(session("member"), G, "pictures"), { code: "not_a_manager" });
  state.other = true;
  await assert.rejects(access.pictureAccess(session("owner"), G, "pictures"), { code: "not_a_manager" });
});
