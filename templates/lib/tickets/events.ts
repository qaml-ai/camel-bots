// The bus (seams.md, section 3): what other modules ask of tickets. Four events in: `tickets:open` (open one for
// someone, with the module's own answers, lines and buttons), `tickets:update` (new lines or buttons; `side` counts as
// that side writing), `tickets:close` (with an outcome), `tickets:ping` (get a person on it). Tickets emits
// `tickets:opened`, `tickets:closed` and `tickets:rated` itself (open.ts, close.ts). A listener acts only on its own.
import { fitText, isBusy, type Listener } from "../core/index.ts";
import type { SETTINGS } from "./settings.ts";
import { getTicket, save } from "./store.ts";
import { refreshCards } from "./cards.ts";
import { openTicket } from "./open.ts";
import { closeTicket } from "./close.ts";
import { notifyAfter, type Again } from "./staff.ts";
import { setCheck } from "./timers.ts";

type On = { [K in "tickets:open" | "tickets:update" | "tickets:close" | "tickets:ping"]: Listener<K, typeof SETTINGS> };

export const LISTENERS: On = {
  "tickets:open": (data, ctx, core) => openTicket(ctx, core, {
    guild: data.guild, user: data.user, type: data.type, channel: data.channel ?? null, from: data.from, ref: data.ref, heading: data.heading,
    answers: (data.answers ?? []).slice(0, 5).map(found => ({ label: fitText(found.label, 100), value: fitText(found.value, 700) })),
    lines: (data.lines ?? []).slice(0, 3), rows: (data.rows ?? []).slice(0, 1), answer: data.answer,
  }),

  "tickets:update": async (data, ctx, core) => {
    const t = await getTicket(ctx, data.guild, data.number);
    if (t?.status !== "open") return;
    const extra = { ...t.extra, heading: data.heading ?? t.extra.heading, lines: data.lines?.slice(0, 3).map(line => fitText(line, 300)) ?? t.extra.lines, rows: data.rows?.slice(0, 1) ?? t.extra.rows };
    // A button press isn't a message: `side` counts as that side writing now, as a message from it would.
    const side = data.side ? { last_side: data.side, last_at: Date.now(), reminders: 0, close_asked_at: 0 } : {};
    await save(ctx, t, { extra, ...side });
    await refreshCards(ctx, core, t);
    if (data.side) await setCheck(ctx, core, t);
  },

  "tickets:close": async (data, ctx, core) => {
    const t = await getTicket(ctx, data.guild, data.number);
    if (t?.status !== "open") return;
    const how = { by: data.by, reason: data.reason, outcome: data.outcome };
    // A busy Discord undoes the close (in its own savepoint here), and a throw is lost, as the ping's was: a timer closes it a minute later.
    await ctx.sql.transaction(() => closeTicket(ctx, core, t, how)).catch(error => {
      if (!isBusy(error)) throw error;
      return core.timers.set({ guild: data.guild, kind: "again", key: `${data.number}:close`, when: 60_000, data: { do: "close", user: how.by, reason: how.reason, outcome: how.outcome } satisfies Again });
    });
  },

  "tickets:ping": async (data, ctx, core) => {
    const t = await getTicket(ctx, data.guild, data.number);
    // A busy Discord sets a timer: a throw here is lost (the emitting module goes on), and the ping with it.
    if (t?.status === "open") await notifyAfter(ctx, core, t, { do: "ping", text: data.text });
  },
};
