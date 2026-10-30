// Counting's settings, as /settings shows them (in this order). Change a default here.
import type { Core, Settings } from "../core/index.ts";

export const SETTINGS = {
  channel: { kind: "channel", label: "Counting channel", empty: "Off", channelTypes: ["text"], help: "Members count up here, one number a message. The bot must be added there." },
  twice: { kind: "toggle", label: "Count twice in a row", default: false, help: "Off means someone else has to count between your numbers." },
  onMistake: { kind: "choice", label: "A wrong number", default: "reset", choices: { reset: "Start again from 1", ignore: "Ignore wrong numbers" } },
  saves: { kind: "toggle", label: "Saves", default: true, help: "Every 100 numbers the channel earns a save, 3 at most. A mistake uses one instead of starting over." },
  react: { kind: "toggle", label: "React to right numbers", default: true, help: "A ✅ on each right number. Off saves a Discord call a message." },
} as const satisfies Settings;

export type CountingCore = Core<typeof SETTINGS>;
export type CountingSettings = Awaited<ReturnType<CountingCore["settings"]>>;
