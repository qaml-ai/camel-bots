import { useId, useState, type ReactNode } from "react";
import { cn } from "@/lib/utils";
import { pressEnded } from "./actions";
import { isSomething, plain } from "./format";
import { usePageHost } from "./host";
import { useSaves } from "./saves";

/**
 * Kit 4's Switch (spec 3): an on/off that saves when pressed. `<Switch label="Welcome new members" value={…}
 * action={bot.method("setWelcome")} />` calls the method with `{ ...args, [name]: true|false }` (`name` is "on" unless
 * given).
 *
 * On the page, in a card and in a row's window it is a Settings row: its label on the left, its hint under it, the
 * dashboard's Switch on the right, with the Settings board's measurements (index.css, `.dash-setting.is-switch`).
 * Switches that follow each other are one card of rows (render.tsx), as Discord's settings lists are. In a List row or
 * a Table's actions cell it is the Switch alone, its label its name for a screen reader.
 *
 * It flips at once. One call at a time: presses while one is on its way come down to the last state wanted, sent when
 * it ends (saves.ts). A failure or the bot's no puts it back to what the server says and shows the words in the toast;
 * the method's done words show as a Button's do. Once saved it follows the server again as soon as the server's value
 * changes. `disabled` greys it, and it takes no press. The method still checks:
 * the switch is for looks, the server decides.
 */

/** A Settings row (the page, a card, a row's window), or the switch alone (a List row, a Table's actions cell). */
export type SwitchPlace = "setting" | "row";

export function SwitchView({ props, place }: { props: Record<string, unknown>; place: SwitchPlace }) {
  const host = usePageHost();
  const id = useId();
  const method = typeof props.action === "string" && props.action ? props.action : null;
  const name = typeof props.name === "string" && props.name ? props.name : "on";
  const args = props.args && typeof props.args === "object" && !Array.isArray(props.args) ? props.args as Record<string, unknown> : {};
  const label = props.label === undefined || props.label === null ? "" : plain(props.label);
  const hint = props.hint === undefined || props.hint === null ? "" : plain(props.hint);
  const disabled = !method || isSomething(props.disabled);
  const server = isSomething(props.value);
  // What was pressed, and what the server said then. It shows while its calls are on their way, and after they worked
  // until the server says something new: a value read from the row of an open window is the row's copy, which no call
  // changes, so it would put the switch back.
  const [wanted, setWanted] = useState<{ value: boolean; base: boolean } | null>(null);
  const saves = useSaves(method, (result, more) => {
    if (result.outcome !== "ok") setWanted(null);
    else if (!more) setWanted(old => (old ? { ...old } : old));
    // The words go in the toast, wherever the switch is: it has no note of its own (pressEnded's `here` false).
    pressEnded(result, false, host, () => {});
  });
  const on = wanted && (saves.busy || wanted.base === server) ? wanted.value : server;
  const press = () => {
    if (disabled) return;
    const next = !on;
    setWanted({ value: next, base: server });
    saves.want({ ...args, [name]: next });
  };
  const control = <input id={id} type="checkbox" role="switch" className="dash-switch" checked={on} disabled={disabled}
    aria-label={place === "row" ? label : undefined} aria-describedby={place !== "row" && hint ? `${id}-hint` : undefined} onChange={press} />;
  if (place === "row") return <span className="dash-switch-alone">{control}</span>;
  return <SwitchRow id={id} label={label} hint={hint} disabled={disabled}>{control}</SwitchRow>;
}

/** A Settings row of a switch: its words on the left (the label is the switch's), the switch on the right. */
export function SwitchRow({ id, label, hint, disabled, busy, children }: { id?: string; label: ReactNode; hint?: ReactNode; disabled?: boolean; busy?: boolean; children: ReactNode }) {
  return <div className={cn("dash-setting is-switch", disabled && "is-off")} aria-busy={busy || undefined}>
    <div className="dash-setting-words">
      {id ? <label className="dash-setting-title" htmlFor={id}>{label}</label> : <div className="dash-setting-title">{label}</div>}
      {hint ? <p id={id ? `${id}-hint` : undefined} className="dash-setting-note">{hint}</p> : null}
    </div>
    <div className="dash-setting-control">{children}</div>
  </div>;
}
