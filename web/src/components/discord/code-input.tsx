import { useI18n as useMessageTranslation } from "@/i18n";
import { useRef, type RefObject } from "react";
import { CODE_LENGTH, enterDigits, pasteDigits, type CodeBoxes } from "@/lib/email-code";

import { useI18n } from "@/i18n";
export const EMPTY_CODE: readonly string[] = Array.from({ length: CODE_LENGTH }, () => "");

/** Puts the focus in a code's first empty box (the last when it's full), its group being `group`. */
export function focusCode(group: HTMLElement | null) {
  const boxes = [...(group?.querySelectorAll("input") ?? [])];
  const box = boxes.find((input) => !input.value) ?? boxes.at(-1);
  box?.focus();
  box?.select();
}

/**
 * A 6-digit code in six boxes. A digit moves on to the next box; Backspace in an empty one goes back; a paste fills
 * them all (a whole code from the first box, wherever it lands), and so does a phone's autofill from the email.
 * Enter is `onEnter`: the boxes sit inside other forms, so they never submit one.
 */
export function CodeInput({ value, onChange, onEnter, invalid, disabled, describedBy, ref }: {
  value: readonly string[];
  onChange: (boxes: string[]) => void;
  onEnter: () => void;
  invalid?: boolean;
  disabled?: boolean;
  /** The error under it. */
  describedBy?: string;
  /** The boxes' group (for focusCode). */
  ref?: RefObject<HTMLDivElement | null>;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const boxes = useRef<Array<HTMLInputElement | null>>([]);
  const focusBox = (index: number) => {
    const box = boxes.current[index];
    box?.focus();
    box?.select();
  };
  const apply = ({ boxes: next, focus }: CodeBoxes) => {
    onChange(next);
    focusBox(focus);
  };
  return (
    <div ref={ref} role="group" aria-label={t("6-digit code")} className="flex min-w-0 flex-[0_1_270px] gap-1.5">
      {EMPTY_CODE.map((_, index) => (
        <input
          key={index}
          ref={(element) => {
            boxes.current[index] = element;
          }}
          value={value[index] ?? ""}
          disabled={disabled}
          inputMode="numeric"
          pattern="[0-9]*"
          autoComplete={index === 0 ? "one-time-code" : "off"}
          aria-label={translateMessage("Digit {value1} of {value2}", { value1: index + 1, value2: CODE_LENGTH })}
          aria-invalid={invalid || undefined}
          aria-describedby={describedBy}
          onFocus={(event) => event.target.select()}
          onChange={(event) => apply(enterDigits(value, index, event.target.value))}
          onPaste={(event) => {
            event.preventDefault();
            apply(pasteDigits(value, index, event.clipboardData.getData("text")));
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              onEnter();
            } else if (event.key === "Backspace" && !value[index] && index > 0) {
              event.preventDefault();
              const next = [...value];
              next[index - 1] = "";
              apply({ boxes: next, focus: index - 1 });
            } else if (event.key === "ArrowLeft" && index > 0) {
              event.preventDefault();
              focusBox(index - 1);
            } else if (event.key === "ArrowRight" && index < CODE_LENGTH - 1) {
              event.preventDefault();
              focusBox(index + 1);
            }
          }}
          className="h-[46px] max-w-10 min-w-0 flex-1 basis-0 rounded-md border border-input bg-dc-field text-center text-xl font-semibold text-dc-strong tabular-nums caret-dc-strong outline-none transition-[border-color] focus:border-brand disabled:opacity-50 aria-invalid:border-destructive"
        />
      ))}
    </div>
  );
}
