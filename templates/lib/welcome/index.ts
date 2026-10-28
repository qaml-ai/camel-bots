// Welcome: a welcome card for each new member (with roles given on joining and an optional DM), goodbyes, role pickers
// staff post (`welcome role-panel`), and `welcome test` to preview the card. README.md says what to change where.
import type { Command } from "camel-bots";
import { defineModule, fitText } from "../core/index.ts";
import { ROLE_PANELS, WELCOME_DM } from "./config.ts";
import { SETTINGS } from "./settings.ts";
import { MIGRATIONS } from "./store.ts";
import { memberJoined, memberLeft, testCommand, welcomeJob } from "./join.ts";
import { pickRoles, rolePanelCommand } from "./roles.ts";
import { ROLE, ROLES } from "./views.ts";

const COMMANDS: Command[] = [
  { name: "test", group: "welcome", description: "See the welcome card as new members get it", requires: ["manageServer"], ephemeral: true },
  {
    name: "role-panel", group: "welcome", description: "Post a role picker in this channel", requires: ["manageRoles"], ephemeral: true,
    options: [{ name: "panel", description: "Which picker", type: "string", choices: ROLE_PANELS.slice(0, 25).map(panel => ({ name: fitText(panel.title, 100), value: panel.id })) }],
  },
];

export default defineModule({
  id: "welcome",
  title: "Welcome",
  description: "Welcome cards, roles on joining, goodbyes and role pickers.",
  migrations: MIGRATIONS,
  settings: SETTINGS,
  // members: join and leave events (Discord's members intent: README.md). roles: roles on joining and role pickers.
  // messages: the welcome DM, only with WELCOME_DM on (config.ts): servers are asked for Manage Messages for it.
  manifest: { members: true, roles: true, ...(WELCOME_DM ? { messages: true } : {}), commands: COMMANDS },

  async member(event, ctx, core) {
    if (event.action === "join") await memberJoined(event, ctx, core);
    else await memberLeft(event, ctx, core);
  },

  async command(event, ctx, core) {
    if (event.name === "test") return testCommand(event, ctx, core);
    if (event.name === "role-panel") return rolePanelCommand(event, ctx, core);
  },

  async interaction(event, ctx, core) {
    if (event.customId === ROLES || event.customId.startsWith(`${ROLE}:`)) await pickRoles(event, ctx, core);
  },

  async job(job, ctx, core) {
    await welcomeJob(job, ctx, core);
  },
});
