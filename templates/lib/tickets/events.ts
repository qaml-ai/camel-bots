// The bus (seams.md, section 3): what other modules ask of tickets. Four events in: `tickets:open` (open one for
// someone, with the module's own answers, lines and buttons), `tickets:update` (new lines or buttons; `side` counts as
// that side writing), `tickets:close` (with an outcome), `tickets:ping` (get a person on it). Tickets emits
// `tickets:opened`, `tickets:closed` and `tickets:rated` itself (open.ts, close.ts). A listener acts only on its own.
import type { Ctx } from "camel-bots";
import { fitText, type Events, type Listener } from "../core/index.ts";
import type { SETTINGS, TicketsCore } from "./settings.ts";
import { getTicket, updateTicket } from "./store.ts";
import { mentions, refreshCards } from "./cards.ts";
import { openTicket } from "./open.ts";
import { closeTicket } from "./close.ts";
import { notify } from "./staff.ts";
import { setCheck } from "./timers.ts";

async function update(data: Events["tickets:update"], ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, data.guild, data.number);
  if (!t || t.status !== "open") return;
  t.extra = {
    ...t.extra, ...(data.heading !== undefined ? { heading: data.heading } : {}),
    ...(data.lines ? { lines: data.lines.slice(0, 3).map(line => fitText(line, 300)) } : {}), ...(data.rows ? { rows: data.rows.slice(0, 1) } : {}),
  };
  // A button press isn't a message: `side` says which side just acted, as a message from it would.
  if (data.side) Object.assign(t, { last_side: data.side, last_at: Date.now(), reminders: 0, close_asked_at: 0, ...(data.side === "member" ? { last_member_at: Date.now() } : {}) });
  await updateTicket(ctx, data.guild, t.number, { extra: t.extra, last_side: t.last_side, last_at: t.last_at, reminders: t.reminders, close_asked_at: t.close_asked_at, last_member_at: t.last_member_at });
  await refreshCards(ctx, core, data.guild, t);
  if (data.side) await setCheck(ctx, core, data.guild, t);
}

async function ping(data: Events["tickets:ping"], ctx: Ctx, core: TicketsCore): Promise<void> {
  const t = await getTicket(ctx, data.guild, data.number);
  if (!t) return;
  const line = `🔔 ${mentions(t.claimed_by ? [t.claimed_by] : t.pinged)}, ${data.text}`;
  await notify(ctx, core, data.guild, t, line, line, "staff");
}

type On = { [K in "tickets:open" | "tickets:update" | "tickets:close" | "tickets:ping"]: Listener<K, typeof SETTINGS> };

export const LISTENERS: On = {
  "tickets:open": (data, ctx, core) => openTicket(ctx, core, {
    guild: data.guild, user: data.user, type: data.type, channel: data.channel ?? null, from: data.from, ref: data.ref,
    answers: (data.answers ?? []).slice(0, 5).map(found => ({ label: fitText(found.label, 100), value: fitText(found.value, 700) })),
    ...(data.heading ? { heading: data.heading } : {}), lines: (data.lines ?? []).slice(0, 3), rows: (data.rows ?? []).slice(0, 1), answer: data.answer,
  }),
  "tickets:update": update,
  "tickets:close": async (data, ctx, core) => {
    const t = await getTicket(ctx, data.guild, data.number);
    if (t?.status === "open") await closeTicket(ctx, core, data.guild, t, { by: data.by, reason: data.reason, outcome: data.outcome });
  },
  "tickets:ping": ping,
};

