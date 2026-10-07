// Fixed trusted fault-injection helper. Generated Worker source is compiled only,
// never evaluated on this host; the executor waits so the parent can kill it.
import { PlaygroundState } from "../../runner/playground-state.ts";
import { starter } from "../../server/domain.ts";
const state = new PlaygroundState(process.argv[2], async () => {
  process.stdout.write("ADMITTED\n");
  setInterval(() => {}, 1000);
  return await new Promise(() => {});
});
await state.simulate("a", process.argv[3], starter(), {
  version: 1,
  kind: "discord.message",
  guildId: "1556799757756661770",
  id: "crash-attempt",
  channelId: "general",
  author: "Miguel",
  text: "@bot hi",
  mentioned: true,
});
