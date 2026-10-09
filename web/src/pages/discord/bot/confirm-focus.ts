import { useMemo, useRef } from "react";

/**
 * Focus for a confirm that opens in place of the button that asked (Roll back, Disconnect…): it takes the focus on its
 * safe choice (Cancel, Keep it), so a second Enter can't do what it asks, and it's read out with its question (the
 * group's name, and `aria-describedby` on that button). Called off, the focus goes back to the button that asked.
 * The refs are stable, so they only act when their element mounts.
 */
export function useConfirmFocus() {
  const back = useRef(false);
  return useMemo(
    () => ({
      /** On the button that opens the confirm. */
      asker: (element: HTMLElement | null) => {
        if (element && back.current) {
          back.current = false;
          element.focus();
        }
      },
      /** On the confirm's safe button. */
      safe: (element: HTMLElement | null) => element?.focus(),
      /** When it's called off (or done, and the asker stays): the asker takes the focus back once it's shown again. */
      return: () => {
        back.current = true;
      },
    }),
    [],
  );
}
