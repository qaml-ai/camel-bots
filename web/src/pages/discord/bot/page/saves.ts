import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { doneToast, newCallId, problemOf } from "./actions";
import { toastPlace } from "./toast-room";
import { usePageHost, type CallResult, type PageHost } from "./host";

/**
 * Kit 4: what a control that saves as it is pressed sends (a Switch, spec 3; a list dragged into a new order, spec 11).
 * The control shows the new state at once; here the calls go out one at a time. A press while one is on its way is
 * not sent then: the last state wanted waits, and goes when that call has worked, unless it is the state just saved.
 * A call that fails drops what waits (the control goes back to what the server says). A call whose answer was lost
 * keeps its id for the next try of the same args, so the server answers once for both (a write is never retried by
 * itself, as a Button's).
 */
export class Saves {
  private sending: string | null = null;
  private waiting: Record<string, unknown> | null = null;
  private lost: { key: string; id: string } | null = null;

  /**
   * `call`: sends one call and says how it ended. `ended`: each call's end, and whether another goes after it (`more`:
   * the control keeps showing what it shows, since its state is not saved yet).
   */
  constructor(private readonly call: (args: Record<string, unknown>, callId: string) => Promise<CallResult>, private readonly ended: (result: CallResult, more: boolean) => void) {}

  /** Whether a call is on its way. */
  get busy(): boolean { return this.sending !== null; }

  /** These args are what the control wants saved now. */
  want(args: Record<string, unknown>): void {
    if (this.sending !== null) { this.waiting = args; return; }
    void this.send(args);
  }

  private async send(args: Record<string, unknown>): Promise<void> {
    const key = JSON.stringify(args);
    const id = this.lost?.key === key ? this.lost.id : newCallId();
    this.lost = null;
    this.sending = key;
    let result: CallResult;
    try {
      result = await this.call(args, id);
    } catch (error) {
      result = { outcome: "failed", error: { status: 0, code: "failed", message: error instanceof Error ? error.message : "" } };
    }
    this.sending = null;
    const next = this.waiting;
    this.waiting = null;
    if (result.outcome === "ok" && next && JSON.stringify(next) !== key) {
      this.ended(result, true);
      void this.send(next);
      return;
    }
    if (result.outcome === "unknown") this.lost = { key, id };
    this.ended(result, false);
  }
}

/**
 * A control's Saves, kept for its life. Its method, the host and `ended` are read as each call goes, so a control
 * drawn again with new ones uses those. No method (pruned, or not a name): nothing is sent, and the call ends failed.
 */
export function useSaves(method: string | null, ended: (result: CallResult, more: boolean) => void): Saves {
  const host = usePageHost();
  const latest = useRef({ host, method, ended });
  latest.current = { host, method, ended };
  const saves = useRef<Saves | null>(null);
  saves.current ??= new Saves(
    (args, id) => {
      const { host: now, method: name } = latest.current;
      return name ? now.call(name, args, id) : Promise.resolve({ outcome: "failed", error: { status: 404, code: "not_found", message: "" } });
    },
    (result, more) => latest.current.ended(result, more),
  );
  return saves.current;
}

/**
 * How a control that saves as it is pressed says how its save ended (a Switch, a list put in order), in the one place
 * a Button's done words already show: the page's toast, bottom centre. The method's done words in the success look; the
 * bot's no titled "{bot} says" with its words under it, so they never read as the app's own; anything else in our
 * words. One press, one toast: a call with another coming after it (`more`) says nothing, the last one speaks.
 */
export function toastEnded(result: CallResult, more: boolean, host: Pick<PageHost, "t" | "isOwner" | "botName">) {
  if (more) return;
  if (result.outcome === "ok") { if (result.done) doneToast(result.done, host); return; }
  // Kit 5, round 3: above the control pressed, never over it (toast-room.ts).
  const place = () => ({ position: "bottom-center" as const, ...toastPlace() });
  if (result.outcome === "refused") { toast.error(host.t("{bot} says", { bot: host.botName }), { description: result.words, ...place() }); return; }
  const problem = problemOf(result, host);
  if (problem) toast.error(problem.words, { description: problem.details, ...place() });
}

/**
 * `usePressed`'s rule, alone: what shows, and whether what was pressed can go (`caughtUp`): its saves have ended and
 * the server's value has moved from `base` or matches what was pressed.
 */
export function pressedView<T>(pressed: { value: T; base: T } | null, server: T, busy: boolean, same: (a: T, b: T) => boolean = Object.is): { shown: T; caughtUp: boolean } {
  const caughtUp = pressed !== null && !busy && (!same(pressed.base, server) || same(pressed.value, server));
  return { shown: pressed && !caughtUp && (busy || same(pressed.base, server)) ? pressed.value : server, caughtUp };
}

/**
 * What a control that saves as it is pressed shows (a Switch's on or off, a list's order; kit 4): what was pressed
 * (`press`, or `show` without saving, as a key holding a row does), from the press until its saves have ended and the
 * server has caught up: its value has moved from what it was at the press, or come to match what was pressed. From
 * then on, the server's value, so a later change of the server's (another admin, another button) shows. While the
 * server keeps the value it had at the press (a value read from an open window's copy of its row, which no call
 * changes), what was pressed stays. A failure, the bot's no or a lost answer shows the server's at once. The saves'
 * words go in the toast (`toastEnded`). `same` compares two values (`Object.is` unless given).
 */
export function usePressed<T>(server: T, method: string | null, same: (a: T, b: T) => boolean = Object.is): {
  shown: T; busy: boolean; press: (value: T, args: Record<string, unknown>) => void; show: (value: T | null) => void;
} {
  const host = usePageHost();
  const [pressed, setPressed] = useState<{ value: T; base: T } | null>(null);
  const saves = useSaves(method, (result, more) => {
    if (result.outcome !== "ok") setPressed(null);
    // Drawn again as the last save ends, so `busy` is read again.
    else if (!more) setPressed(old => (old ? { ...old } : old));
    toastEnded(result, more, host);
  });
  const { shown, caughtUp } = pressedView(pressed, server, saves.busy, same);
  useEffect(() => { if (caughtUp) setPressed(null); }, [caughtUp]);
  return {
    shown,
    busy: saves.busy,
    press: (value, args) => { setPressed({ value, base: server }); saves.want(args); },
    show: value => setPressed(value === null ? null : { value, base: server }),
  };
}
