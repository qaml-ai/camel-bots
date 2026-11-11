import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/**
 * The dashboard's one select, in page Forms and in Settings: the app's Select (never the computer's own menu) with
 * a field's look on the closed box and the dashboard's menu look on the list, a tick on the chosen line.
 * The field shows 16px like a typed one, and the open list is exactly as wide as its field (its border included) and
 * starts 4px under it (its offset alone: the app's Select would move it 4px more).
 * The words of the open list start where the closed field's words start (the list's 1px edge, its 6px and a line's
 * 6px are the field's 1px edge and 12px).
 *
 * In a window (`size="window"`, a Button's window, kit 2) the list's lines are 40px with the field's own 16px words,
 * at every width, and the list floats past the window's edge: nothing clips it. Elsewhere they keep the app's 32px.
 *
 * The app's Select styles itself with utility classes, so its look is set here in the same way, and the field is not a
 * `dash-input`: index.css's dashboard rules come after the utilities and would win over them. `.dash-select` adds
 * only what no class here gives it (a least height, the words' colour) and the open field's blurple edge, which is
 * meant to win over the app's `border-input`. Focused while closed it keeps the app's grey edge and the keyboard ring,
 * and with a problem the app's red one, open or closed.
 *
 * The field is only ever off while a call runs (a form's, or Settings saving), and nothing fades then: it keeps its
 * full colour where the app's Select would go pale. The line the keyboard or the pointer is on is grey, as in the
 * app's menus.
 */
const FIELD = "dash-select w-full min-w-0 rounded-[8px] bg-dc-field text-[16px] leading-5 shadow-none cursor-pointer disabled:cursor-default disabled:opacity-100 data-[size=default]:h-auto dark:bg-dc-field dark:hover:bg-dc-field [&>svg]:opacity-100";
export const DASH_LIST = "rounded-[8px] border-dc-window-border shadow-[0_8px_24px_rgb(0_0_0/55%)] data-[side=bottom]:translate-y-0 [&_[data-radix-select-viewport]]:min-w-[calc(var(--radix-select-trigger-width)-2px)] [&_[data-radix-select-viewport]]:p-1.5";
export const DASH_LINE = "min-h-8 rounded-[4px] pl-1.5 leading-[18px] focus:bg-accent focus:text-dc-strong pointer-coarse:min-h-10 [&_svg]:text-current!";
const WINDOW_LINE = "min-h-10 py-2.5 text-base leading-5";

/** Radix has no empty item value, and a choice may well be "": every value goes in behind a mark. */
const MARK = "=";

export interface DashChoice { value: string; label: string }

export function DashSelect({ id, value, choices, onChange, disabled, required, invalid, describedBy, size = "page" }: {
  id: string; value: string; choices: readonly DashChoice[]; onChange: (next: string) => void;
  disabled?: boolean; required?: boolean; invalid?: boolean; describedBy?: string; size?: "page" | "window";
}) {
  const chosen = choices.find(choice => choice.value === value);
  // A select always holds a value, so `required` is told to screen readers and never left to the browser: its
  // check would stop a form without saying why, since the field it checks is a hidden one.
  return <Select value={MARK + value} onValueChange={next => onChange(next.slice(MARK.length))} disabled={disabled}>
    <SelectTrigger id={id} className={cn(FIELD, size === "window" && "dash-select-window")} aria-required={required || undefined} aria-invalid={invalid || undefined} aria-describedby={describedBy}>
      <SelectValue>{chosen ? chosen.label : value}</SelectValue>
    </SelectTrigger>
    <SelectContent position="popper" align="start" sideOffset={4} className={DASH_LIST}>
      {choices.map(choice => <SelectItem key={choice.value} value={MARK + choice.value} className={cn(DASH_LINE, size === "window" && WINDOW_LINE)}>{choice.label}</SelectItem>)}
    </SelectContent>
  </Select>;
}
