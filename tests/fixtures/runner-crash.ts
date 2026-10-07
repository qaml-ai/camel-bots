import { DatabaseSync } from "node:sqlite";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import {
  brokerAt,
  version,
  owner,
  bot,
  guild,
  event,
} from "../helpers/runner-recovery.ts";

const [root, phase] = process.argv.slice(2);
setInterval(() => {}, 1000);
const hang = () => new Promise<never>(() => {});
const checkpoint = (extra = {}) => {
  process.send!({ phase, ...extra });
  return hang();
};
// Synthetic trusted executor only; no model source executes in this child.
let checkingRelease = false;
const broker = brokerAt(
  root,
  async (_a, _e, directory, _namespace, operation) => {
    if (operation === "migrate") {
      if (checkingRelease && phase === "release-check") await checkpoint();
      return { actions: [] };
    }
    if (phase === "admission") await checkpoint();
    const db = new DatabaseSync(join(directory, "fixture.sqlite"));
    db.exec(
      "PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS counter(n INTEGER); INSERT INTO counter VALUES(1)",
    );
    db.close();
    if (phase === "tenant-commit") await checkpoint();
    return { actions: [{ type: "reply", text: "synthetic" }] };
  },
);
await broker.deploy(owner, bot, await version());
if (phase === "owner") await checkpoint();
if (phase.startsWith("release-")) {
  checkingRelease = true;
  const replacement = await version("replacement");
  await broker.deploy(owner, bot, replacement);
  await checkpoint({ version: replacement.id });
}
await broker.dispatch(owner, bot, guild, event);
if (phase === "receipt") await checkpoint();
await broker.drain(owner, bot, async () => {
  if (phase === "send-claim") await checkpoint();
  appendFileSync(join(root, "external-effects.txt"), "sent\n");
  if (phase === "send-effect") await checkpoint();
});
throw Error("Unknown synthetic crash phase");
