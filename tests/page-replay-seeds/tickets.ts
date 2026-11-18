// A busy support server: open tickets of every state and type, a closed month with ratings, staff and their stats. Two
// more recordings of it picture the windows the busy one's first rows don't: `claimed` (the team has claimed every
// ticket, the first one a removed type's that Bo has) and `quiet` (nothing open, and the newest closed ticket is the
// owner's own test ticket). The new server has tickets added and nothing opened yet.
import type { ReplaySeed } from "../page-replay.ts";
import { IDS, type TemplateRig } from "../template-harness.ts";
import { ADA, BO, G, HOUR, STAFF, card, filesFor, ok, open, row, seedBusyServer, type Stored } from "../templates-tickets-page-rig.ts";

/** A role for Ping a role (ROLE_PINGS on): pinged in the staff channel for every new ticket. */
const ON_CALL = "100000000000000013";

const busy = {
  module: "tickets",
  // A member with three open tickets at once, and a word nobody matches.
  search: ["Mika", "zzzz"],
  async seed(rig) {
    const made = await seedBusyServer(rig);
    // Ping a role: a bot made with ROLE_PINGS on, and the server's On call role picked.
    const storage = rig.version.manifest.storage === "server" ? "server" : "bot";
    await rig.update(await filesFor({ flag: "ROLE_PINGS", storage }));
    rig.exec("update core_settings set value=json_set(value,'$.pingRole',?) where guild=? and module='tickets'", ON_CALL, G);
    // Needs fixing: the staff channel refused the bot three times (its role lost Send Messages there).
    rig.refuse.set(STAFF, "Missing Permissions (50013)");
    for (let i = 0; i < 3; i++) ok(await rig.click("tickets:setup:anyway:" + STAFF, { messageId: made.setupCard }));
    rig.refuse.delete(STAFF);
    return {
      names: { ...made.names, roles: { ...made.names.roles, [ON_CALL]: { name: "On call", color: 0xc27c0e } } },
      press: [{ method: "tickets_act", args: { action: "claim", number: made.numbers.urgent } }],
    };
  },
} satisfies ReplaySeed;
export default busy;

/** Staff claim every ticket that waits on them, Bo most: the first row is #17, a removed type's, urgent and Bo's. */
export const claimed = {
  module: "tickets",
  async seed(rig) {
    const made = await seedBusyServer(rig);
    ok(await card(rig, row(rig, 1), "prio", { values: ["1"] }));
    ok(await card(rig, row(rig, 17), "prio", { values: ["3"] }));
    ok(await card(rig, row(rig, 17), "claim", { user: BO }));
    const waiting = rig.query<Stored>("select * from tickets_tickets where guild_id=? and status='open' and claimed_by='' order by number", G);
    for (const [i, t] of waiting.entries()) ok(await card(rig, t, "claim", { user: i % 3 === 2 ? ADA : BO }));
    return { names: made.names };
  },
} satisfies ReplaySeed;

/**
 * A quiet evening: every ticket closed. The newest is the owner's own test of the panel, which Bo noted and closed, so
 * its window keeps the staff notes from her, and Reopen (with its confirm) is pictured.
 */
export const quiet = {
  module: "tickets",
  async seed(rig) {
    const made = await seedBusyServer(rig);
    // The seed's own clock, so every close time is whole minutes after its ticket's times.
    const now = made.anchor;
    closeAll(rig, now);
    rig.exec("update tickets_state set burst='[]' where guild_id=?", G);
    const test = await open(rig, made.panelId, ADA, "support", "Testing the new panel before we announce it.");
    ok(await card(rig, test, "note", { user: BO, modal: "tickets-note", fields: { note: "The owner's test ticket. Nothing to do here." } }));
    ok(await card(rig, test, "sclose", { user: BO, modal: "tickets-staff-close", fields: { when: "now", reason: "Test ticket." } }));
    rig.exec("update tickets_tickets set opened_at=?, last_at=?, closed_at=? where guild_id=? and number=?",
      now - 20 * 60_000, now - 15 * 60_000, now - 3 * 60_000, G, test.number);
    return { names: made.names };
  },
} satisfies ReplaySeed;

/** Every open ticket closed by staff an hour after its last message (or 5 minutes ago), half by Bo and half by Ada. */
function closeAll(rig: TemplateRig, now: number) {
  rig.exec(
    `update tickets_tickets set status='closed', closed_by=case when number % 2 = 0 then ? else ? end, close_reason=?,
      close_asked_at=0, closed_at=min(?, last_at + ?) where guild_id=? and status='open'`,
    BO.id, ADA.id, "Sorted in the ticket.", now - 5 * 60_000, HOUR, G,
  );
}

/** A new server: tickets added and nothing opened yet. Its channels are there to pick from. */
export const empty = {
  module: "tickets",
  async seed() {
    return { names: { channels: { [IDS.general]: "general" } } };
  },
} satisfies ReplaySeed;
