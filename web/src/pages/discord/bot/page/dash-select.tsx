import { Select } from "@/components/discord/controls";
import { cn } from "@/lib/utils";

/**
 * The dashboard's one select, in page Forms and in Settings: the app's Select (components/discord/controls.tsx, never
 * the computer's own menu), with a field's look on the closed box and the menu look on the list, Discord's mark on
 * the chosen line. The field shows 16px like a typed one, and the open list is as wide as its field (its border
 * included) and starts 4px under it.
 * The words of the open list start where the closed field's words start (the list's 1px edge, its 6px and a line's
 * 6px are the field's 1px edge and 12px).
 *
 * In a window (`size="window"`, a Button's window, kit 2) the list's lines are 40px with the field's own 16px words,
 * at every width, and the list floats past the window's edge: nothing clips it. Elsewhere they keep the app's 32px.
 *
 * `.dash-select` adds what the dashboard's own rules give it (index.css: a table row's smaller field, a phone
 * window's taller one) and the open field's blurple edge. Focused while closed it keeps the grey edge and the
 * keyboard ring, and with a problem the red one, open or closed.
 *
 * The field is only ever off while a call runs (a form's, or Settings saving), and nothing fades then: it keeps its
 * full colour where the app's Select would go pale. The line the keyboard or the pointer is on is grey, as in the
 * app's menus.
 */
const FIELD = "dash-select disabled:cursor-default disabled:opacity-100 aria-invalid:border-destructive";

export interface DashChoice { value: string; label: string }

export function DashSelect({ id, value, choices, onChange, disabled, required, invalid, describedBy, size = "page" }: {
  id: string; value: string; choices: readonly DashChoice[]; onChange: (next: string) => void;
  disabled?: boolean; required?: boolean; invalid?: boolean; describedBy?: string; size?: "page" | "window";
}) {
  return <Select id={id} value={value} choices={choices} onChange={onChange} disabled={disabled} required={required} invalid={invalid} describedBy={describedBy}
    size={size === "window" ? "lg" : "md"} listSize={size === "window" ? "lg" : "sm"} className={cn(FIELD, size === "window" && "dash-select-window")} />;
}
