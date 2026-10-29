// The public panel members apply from, and keeping every posted panel up to date. Each stored panel keeps a `version`
// (a hash of what it shows): opening, closing, renaming, adding or removing a position edits the stale ones; a code
// change can't edit by itself, so an Apply click and the daily sweep re-render any stale panel too.
import type { Ctx, LayoutMessage } from "camel-bots";
import { COLORS, errorText, fitText } from "../core/index.ts";
import { MAX_PANELS, PANEL_SECTIONS } from "./config.ts";
import { COPY } from "./copy.ts";
import { hash64 } from "./positions.ts";
import type { AppsCore, AppsSettings } from "./settings.ts";
import { dropPanel, listPanels, listPositions, savePanel, setPanelVersion, type Position } from "./store.ts";
import { SEPARATOR, box, button, small, text, titleOf, type Part } from "./views.ts";

export function panelMessage(positions: readonly Position[], settings: AppsSettings): LayoutMessage {
  const shown = positions.filter(position => !position.removed);
  const open = shown.filter(position => position.open);
  const parts: Part[] = [text(`## ${settings.panelTitle}`), text(settings.panelText), SEPARATOR];
  if (!open.length) parts.push(text(COPY.noneOpen));
  else if (shown.length <= PANEL_SECTIONS) {
    for (const position of shown) {
      parts.push({
        type: "section", text: COPY.panelPosition(titleOf(position), position.description, position.questions.length),
        accessory: position.open ? button(`applications:apply:${position.id}`, COPY.apply, "primary") : { ...button(`applications:closed:${position.id}`, COPY.closed), disabled: true },
      });
    }
  } else {
    parts.push({
      type: "row", components: [{
        type: "select", customId: "applications:apply", placeholder: COPY.pickPosition,
        options: open.slice(0, 25).map(position => ({ label: fitText(titleOf(position), 100), value: position.id, ...(position.description ? { description: fitText(position.description, 100) } : {}) })),
      }],
    });
    const closed = shown.filter(position => !position.open).map(position => position.name);
    if (closed.length) parts.push(text(COPY.closedNow(closed)));
  }
  if (settings.atOnce === "one" && open.length) parts.push(small(COPY.oneAtATime));
  return box(COLORS.brand, parts);
}

export const panelVersion = (message: LayoutMessage) => hash64(JSON.stringify(message));

/** Keep a newly posted panel (5 a server: a sixth replaces the oldest). */
export async function keepPanel(ctx: Ctx, guild: string, channel: string, message: string, version: string): Promise<void> {
  const panels = await listPanels(ctx, guild);
  if (panels.length >= MAX_PANELS && !panels.some(panel => panel.channel_id === channel)) await dropPanel(ctx, guild, panels[0]!.channel_id);
  await savePanel(ctx, guild, { channel_id: channel, message_id: message, version });
}

/** Edit every stale panel of a server; one whose message is gone is dropped from the list. */
export async function refreshPanels(ctx: Ctx, core: AppsCore, guild: string, positions?: readonly Position[], settings?: AppsSettings): Promise<void> {
  const panels = await listPanels(ctx, guild);
  if (!panels.length) return;
  const message = panelMessage(positions ?? await listPositions(ctx, guild), settings ?? await core.settings(guild));
  const version = panelVersion(message);
  for (const panel of panels.filter(panel => panel.version !== version)) {
    try {
      await ctx.discord.edit(panel.message_id, message, panel.channel_id);
      await setPanelVersion(ctx, guild, panel.channel_id, version);
    } catch (error) {
      const said = errorText(error);
      core.log(`panel in ${panel.channel_id} not updated: ${said}`);
      if (/unknown (message|channel)|10008|10003|not found|doesn't exist|isn't added/i.test(said)) await dropPanel(ctx, guild, panel.channel_id);
    }
  }
}
