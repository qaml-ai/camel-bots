import { useCallback, useLayoutEffect, useRef, useSyncExternalStore, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

/**
 * Touch acceptance for HyperWrite Autocomplete (phones have no Tab key): tap the gray suggestion or the accept pill to take
 * all of it, and Space finishes a suggested word the way iOS autocomplete does. Everything here is for a coarse pointer
 * only; with a mouse and keyboard the SDK's Tab / Right Arrow behavior is all there is.
 */
export const COARSE_POINTER_QUERY = "(pointer: coarse)";

function coarseQuery(): MediaQueryList | null {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" ? window.matchMedia(COARSE_POINTER_QUERY) : null;
}

function watchCoarse(change: () => void) {
  const query = coarseQuery();
  query?.addEventListener?.("change", change);
  return () => query?.removeEventListener?.("change", change);
}

/** Whether the primary pointer is a finger (phone, tablet). False on the server and with a mouse. */
export function useCoarsePointer(): boolean {
  return useSyncExternalStore(watchCoarse, () => coarseQuery()?.matches ?? false, () => false);
}

export interface DraftCaret {
  value: string;
  selectionStart: number | null;
  selectionEnd: number | null;
}

// A suggestion continues the word being typed when it starts with a letter or digit (or an apostrophe and one, as in
// "I" + "'m"). The word is that run, with inner apostrophes and hyphens ("don't", "well-known").
const WORD_REST = /^['’]?[\p{L}\p{N}\p{M}]+(?:['’-][\p{L}\p{N}\p{M}]+)*/u;

/**
 * What Space inserts instead of a plain space: the rest of the current word from the suggestion, then a space. Null
 * (type a plain space) unless the caret is at the end with nothing selected, the draft ends mid-word, and the visible
 * suggestion continues that word.
 */
export function spaceAcceptText(draft: DraftCaret, suggestion: string): string | null {
  const { value } = draft;
  if (!suggestion || !value) return null;
  if (draft.selectionStart !== value.length || draft.selectionEnd !== value.length) return null;
  if (/\s$/u.test(value)) return null;
  const rest = WORD_REST.exec(suggestion)?.[0];
  return rest ? `${rest} ` : null;
}

/**
 * Insert `text` in place of [from, caret) the way typing does, so the browser's own undo can take it back: execCommand
 * fires the input event React's onChange reads. Where execCommand isn't there (or refuses), the value is set directly.
 */
function insertText(field: HTMLTextAreaElement, text: string, from: number, setValue: (value: string) => void) {
  const end = field.value.length;
  field.setSelectionRange(from, end);
  let done = false;
  try {
    done = typeof document.execCommand === "function" &&
      document.execCommand(text ? "insertText" : "delete", false, text);
  } catch {
    done = false;
  }
  if (done) return;
  const next = field.value.slice(0, from) + text;
  field.value = next;
  field.setSelectionRange(next.length, next.length);
  setValue(next);
}

interface SpaceAccept {
  typed: string;
  accepted: string;
}

/**
 * Wires the touch acceptance paths onto the composer's textarea. `suggestion` is the remaining suggested text the
 * user sees now (empty when none is shown). Returns `acceptSuggestion`, for the tap on the gray text and the pill.
 */
export function useMobileAutocomplete(options: {
  field: RefObject<HTMLTextAreaElement | null>;
  value: string;
  suggestion: string;
  /** Touch device with autocomplete on. When false nothing here does anything. */
  active: boolean;
  onValueChange: (value: string) => void;
}) {
  const { field, value, suggestion, active } = options;
  const latest = useRef(options);
  // What the person saw before this input: the draft and the suggestion drawn after it.
  const seen = useRef({ value, suggestion });
  const applying = useRef(false);
  const lastSpaceAccept = useRef<SpaceAccept | null>(null);
  const reverted = useRef<string | null>(null);

  useLayoutEffect(() => {
    latest.current = options;
    seen.current = { value, suggestion };
  });

  const apply = useCallback((element: HTMLTextAreaElement, text: string, from: number) => {
    applying.current = true;
    try {
      insertText(element, text, from, (next) => latest.current.onValueChange(next));
    } finally {
      applying.current = false;
    }
    seen.current = { value: element.value, suggestion: "" };
  }, []);

  /** Space finished the word: `from` is where the space would have gone (or went). */
  const acceptWordOnSpace = useCallback((element: HTMLTextAreaElement, typed: string, text: string, from: number) => {
    apply(element, text, from);
    lastSpaceAccept.current = { typed, accepted: element.value };
    reverted.current = null;
  }, [apply]);

  useLayoutEffect(() => {
    const element = field.current;
    if (!element || !active) return;

    const onBeforeInput = (event: InputEvent) => {
      if (applying.current || event.isComposing) return;
      const draft = { value: element.value, selectionStart: element.selectionStart, selectionEnd: element.selectionEnd };
      const atEnd = draft.selectionStart === draft.value.length && draft.selectionEnd === draft.value.length;

      // Backspace right after Space finished a word: back to what was typed, and the next Space is a plain one.
      if (event.inputType === "deleteContentBackward") {
        const last = lastSpaceAccept.current;
        lastSpaceAccept.current = null;
        if (last && atEnd && draft.value === last.accepted && event.cancelable) {
          event.preventDefault();
          apply(element, "", last.typed.length);
          reverted.current = last.typed;
        }
        return;
      }
      if (event.inputType !== "insertText" || event.data !== " " || !event.cancelable) return;
      if (reverted.current !== null && draft.value === reverted.current) return;
      // Only what is on screen: the suggestion drawn for exactly this draft.
      if (seen.current.value !== draft.value) return;
      const text = spaceAcceptText(draft, seen.current.suggestion);
      if (!text) return;
      event.preventDefault();
      acceptWordOnSpace(element, draft.value, text, draft.value.length);
    };

    // Keyboards that commit the space with the word (composition) or send a beforeinput we can't cancel: the space is
    // already in, so finish the word over it. Never runs after a cancelled beforeinput, as no space went in.
    const onInput = (event: Event) => {
      if (applying.current) return;
      const input = event as InputEvent;
      const before = seen.current;
      const now = element.value;
      if (now !== before.value) {
        if (lastSpaceAccept.current && now !== lastSpaceAccept.current.accepted) lastSpaceAccept.current = null;
        if (reverted.current !== null && now !== reverted.current && now !== `${reverted.current} `) reverted.current = null;
      }
      if (input.isComposing || (input.inputType !== "insertText" && input.inputType !== "insertCompositionText")) return;
      if (now !== `${before.value} ` || element.selectionStart !== now.length || element.selectionEnd !== now.length) return;
      if (reverted.current !== null && before.value === reverted.current) return;
      const text = spaceAcceptText({ value: before.value, selectionStart: before.value.length, selectionEnd: before.value.length }, before.suggestion);
      if (!text) return;
      acceptWordOnSpace(element, before.value, text, before.value.length);
    };

    element.addEventListener("beforeinput", onBeforeInput);
    element.addEventListener("input", onInput);
    return () => {
      element.removeEventListener("beforeinput", onBeforeInput);
      element.removeEventListener("input", onInput);
    };
  }, [field, active, apply, acceptWordOnSpace]);

  useLayoutEffect(() => {
    if (!active) {
      lastSpaceAccept.current = null;
      reverted.current = null;
    }
  }, [active]);

  /** Take the whole visible suggestion (tap on the gray text, or the pill), keeping the keyboard up. */
  const acceptSuggestion = useCallback(() => {
    const element = field.current;
    const { suggestion: shown, value: shownFor } = seen.current;
    if (!element || !latest.current.active || !shown || element.value !== shownFor) return false;
    if (element.ownerDocument.activeElement !== element) element.focus({ preventScroll: true });
    apply(element, shown, element.value.length);
    lastSpaceAccept.current = null;
    reverted.current = null;
    return true;
  }, [field, apply]);

  return { acceptSuggestion };
}

/**
 * Props for something tapped to accept (the gray suggestion, the pill) without the keyboard closing: pointerdown is
 * cancelled so the textarea keeps focus, and the tap accepts on pointerup, since WebKit sends no click after a cancelled
 * pointerdown. A click still accepts when it isn't the tail of a handled tap (keyboard, screen reader). `hit` narrows
 * which targets count (event delegation from a container).
 */
export function useTapToAccept(accept: () => unknown, enabled: boolean, hit: (target: Element) => boolean = () => true) {
  const down = useRef<number | null>(null);
  const tappedAt = useRef(0);
  const target = (event: { target: EventTarget | null }) =>
    enabled && event.target instanceof Element && hit(event.target);
  return {
    onPointerDown(event: ReactPointerEvent) {
      if (!target(event)) return;
      event.preventDefault();
      down.current = event.pointerId;
    },
    onPointerUp(event: ReactPointerEvent) {
      const ours = down.current === event.pointerId;
      down.current = null;
      if (!ours || !target(event)) return;
      tappedAt.current = event.timeStamp || performance.now();
      accept();
    },
    onPointerCancel() {
      down.current = null;
    },
    onMouseDown(event: ReactMouseEvent) {
      if (target(event)) event.preventDefault();
    },
    onClick(event: ReactMouseEvent) {
      if (!target(event)) return;
      const now = event.timeStamp || performance.now();
      if (tappedAt.current && now - tappedAt.current < 1000) return;
      accept();
    },
  };
}
