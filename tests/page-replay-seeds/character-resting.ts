// The character's page while it rests (a `-resting` variant for the replay follow-up, which keys recordings by file
// name: replay/character-resting.json). The same busy server as character.ts, with the bot's AI budget for today used
// up, so the head says Resting and when it's back. Not in index.ts until the follow-up can record a variant.
import type { ReplaySeed } from "../page-replay.ts";
import base from "./character.ts";

const seed: ReplaySeed = {
  ...base,
  async seed(rig) {
    const made = await base.seed(rig);
    // As converse.ts's markRest keeps it: bot-wide, in the shared store, tried again within the hour.
    rig.execIn(null, "create table if not exists kv (key text primary key not null, value text not null)");
    rig.execIn(null, "insert into kv (key, value) values ('character:rest', ?) on conflict (key) do update set value = excluded.value", String(Date.now() + 3_600_000));
    return made;
  },
};
export default seed;
