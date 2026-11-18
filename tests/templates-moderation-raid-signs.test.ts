// A raid's signs (templates/lib/moderation/raid.ts signLines): one line for each kind of sign, the newer in place of
// the older, on the raid card and in the page's raid block (moderation_overview's started_line). A join flood used to
// say "N new accounts joined in a minute" once for every join past the line. A row kept before kinds were (its texts
// newline-joined, several kinds on one line) reads the same way. The rig is the moderation tests'.
import { test } from "node:test";
import assert from "node:assert/strict";
import { IDS, type TemplateRig } from "./template-harness.ts";
import { all, decideWith, edits, fireTimers, message, newAccount, ok, rigWith, skip, type Person } from "./templates-moderation-rig.ts";

const options = { skip, timeout: 120_000 };
const JOINS = (n: number) => `${n} new accounts joined in a minute (usually 0).`;

const stored = (rig: TemplateRig) => rig.query<{ signs: string }>("select signs from moderation_raids where guild_id = ? and state = 'on'", IDS.guildA)[0]?.signs;
/** What the raid card says now: its timer fired, the last edit's description. */
async function cardLine(rig: TemplateRig): Promise<string> {
  const card = edits(all(await fireTimers(rig, "raidcard"))).filter(sent => sent.embeds?.[0]?.title === "Possible raid").at(-1);
  assert.ok(card, "the raid card was drawn again");
  return card.embeds![0]!.description ?? "";
}
async function startedLine(rig: TemplateRig): Promise<string> {
  const run = await rig.pageAs("owner", "data", "moderation_overview", {});
  ok(run);
  return (run.outcome.result as { raid?: { started_line: string } }).raid?.started_line ?? "";
}
async function joins(rig: TemplateRig, n: number): Promise<Person[]> {
  const joiners = Array.from({ length: n }, (_, i) => newAccount(1, `J${i}`));
  for (const user of joiners) ok(await rig.member("join", { user }));
  return joiners;
}

test("a join flood is one join line with the latest count, on the raid card and in the page's raid block", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    // The line is 10 joins in a minute: joins 10, 11 and 12 are each a sign.
    await joins(rig, 12);
    assert.equal(stored(rig), JOINS(12));
    const card = await cardLine(rig);
    assert.match(card, /^Started <t:\d+(:\w)?>\. 12 new accounts joined in a minute \(usually 0\)\.$/);
    assert.equal(card.match(/joined in a minute/g)?.length, 1, card);
    assert.equal(await startedLine(rig), `Started just now. ${JOINS(12)}`);
  } finally { rig.close(); }
});

test("a raid with two kinds of sign has a line for each, each with its latest count", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    const joiners = await joins(rig, 12);
    // Six of the new accounts send the same message: the fifth makes it a sign, the sixth raises its count.
    for (const user of joiners.slice(0, 6)) ok(await message(rig, "everyone join the best server ever at this place now", { user }));
    assert.equal(stored(rig), `${JOINS(12)}\n6 accounts sent the same message.`);
    const both = `${JOINS(12)} 6 accounts sent the same message.`;
    assert.ok((await cardLine(rig)).endsWith(`. ${both}`));
    assert.equal(await startedLine(rig), `Started just now. ${both}`);
  } finally { rig.close(); }
});

test("a raid row kept by the code before (each join's line, two kinds on one line) reads as one line a kind, and its next sign replaces the old join line", options, async () => {
  const rig = await rigWith();
  try {
    decideWith(rig, {});
    await joins(rig, 12);
    const before = [JOINS(10), JOINS(11), JOINS(12), "5 accounts sent the same message. 8 new accounts posted at once."].join("\n");
    rig.exec("update moderation_raids set signs = ? where guild_id = ?", before, IDS.guildA);
    const read = `${JOINS(12)} 5 accounts sent the same message. 8 new accounts posted at once.`;
    assert.equal(await startedLine(rig), `Started just now. ${read}`);
    // One more join: the row is kept one line a kind from then on.
    ok(await rig.member("join", { user: newAccount(1, "J12") }));
    assert.equal(stored(rig), [JOINS(13), "5 accounts sent the same message.", "8 new accounts posted at once."].join("\n"));
    const now = `${JOINS(13)} 5 accounts sent the same message. 8 new accounts posted at once.`;
    assert.ok((await cardLine(rig)).endsWith(`. ${now}`));
    assert.equal(await startedLine(rig), `Started just now. ${now}`);
  } finally { rig.close(); }
});
