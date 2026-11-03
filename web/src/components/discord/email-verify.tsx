import { CircleCheck, Loader2, Mail } from "lucide-react";
import { useEffect, useId, useRef, useState, type RefObject } from "react";
import { ApiError, type Me, type MeEmail } from "@/api";
import { errorText, useConfirmEmailCode, useRequestEmailCode } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { addressProblem, ADDRESS_MAX, CODE_LENGTH, countdown, secondsLeft } from "@/lib/email-code";
import { CodeInput, EMPTY_CODE, focusCode } from "./code-input";

import {T, useI18n} from "@/i18n";

/** A link-like button, Discord's blue. */
export const linkButton = "cursor-pointer text-dc-link hover:underline focus-visible:underline focus-visible:outline-none disabled:cursor-default disabled:text-dc-faint disabled:no-underline";

/**
 * Adding an email with a 6-digit code, without leaving where the person is (Get help's "How we'll reply", and the
 * "Your email" dialog): the address and Send code; then the code from that email in six boxes and Confirm, with Resend
 * after a minute and Use a different email. Confirmed, the address is their email everywhere the app shows it
 * (useConfirmEmailCode), and `onConfirmed` hears so. `onCancel` puts back what was there before (a Cancel link under
 * the address); without one there's nothing to go back to.
 */
export function EmailVerify({ onConfirmed, onCancel }: { onConfirmed: (me: Me) => void; onCancel?: () => void }) {
  const { t } = useI18n();
  const request = useRequestEmailCode();
  const confirm = useConfirmEmailCode();
  const [address, setAddress] = useState("");
  // The code on its way: to where, and when another can be asked for.
  const [sent, setSent] = useState<{ address: string; at: number; resendAt: number } | null>(null);
  const [code, setCode] = useState<readonly string[]>(EMPTY_CODE);
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const input = useRef<HTMLInputElement>(null);
  const boxes = useRef<HTMLDivElement>(null);
  const [codeReset, setCodeReset] = useState(0);
  const now = useNow(!!sent);
  // Never more than was asked for, before the clock's first tick.
  const left = sent ? secondsLeft(sent.resendAt, Math.max(now, sent.at)) : 0;

  // Each step takes the focus as it shows: the address, or the code's first box.
  useEffect(() => {
    if (sent) focusCode(boxes.current);
    else input.current?.focus();
  }, [sent, codeReset]);

  const sendCode = (to: string) => {
    const problem = addressProblem(to);
    if (problem) {
      setError(problem);
      input.current?.focus();
      return;
    }
    setError(null);
    request.mutate(to.trim(), {
      onSuccess: (result) => {
        setSent({ address: result.address, at: Date.now(), resendAt: Date.now() + result.resendInSeconds * 1000 });
        setCode(EMPTY_CODE);
      },
      onError: (failure) => {
        setError(errorText(failure));
        // Too soon for another: the wait shows where Resend is.
        if (sent && failure instanceof ApiError && failure.retryAfter) setSent({ ...sent, at: Date.now(), resendAt: Date.now() + failure.retryAfter * 1000 });
      },
    });
  };

  const confirmCode = () => {
    if (confirm.isPending) return;
    const digits = code.join("");
    if (digits.length < CODE_LENGTH) {
      setError("The code is 6 digits");
      focusCode(boxes.current);
      return;
    }
    setError(null);
    confirm.mutate(digits, {
      onSuccess: onConfirmed,
      onError: (failure) => {
        setError(errorText(failure));
        setCode(EMPTY_CODE);
        // Focus after React commits the empty boxes. A frame can run before that commit and pick the last full box.
        setCodeReset((reset) => reset + 1);
      },
    });
  };

  const problem = error ? (
    <p id={errorId} role="alert" className="text-[13px] text-dc-red-text">
      {error}
    </p>
  ) : null;

  if (!sent) {
    return (
      <div className="grid min-w-0 gap-3 rounded-md border bg-card p-3">
        <div className="flex flex-wrap gap-2">
          <Input
            ref={input}
            type="email"
            autoComplete="email"
            aria-label={t("Email address")}
            placeholder={t("Email address")}
            maxLength={ADDRESS_MAX}
            value={address}
            aria-invalid={!!error || undefined}
            aria-describedby={error ? errorId : undefined}
            onChange={(event) => {
              setAddress(event.target.value);
              if (error) setError(null);
            }}
            onKeyDown={(event) => {
              // Inside Get help's form: Enter sends the code, not the request.
              if (event.key === "Enter") {
                event.preventDefault();
                if (!request.isPending) sendCode(address);
              }
            }}
            className="h-9 min-w-0 flex-[1_1_180px]"
          />
          <Button type="button" variant="blurple" disabled={request.isPending} onClick={() => sendCode(address)}>
            {request.isPending ? <Loader2 aria-hidden className="animate-spin" /> : null}
             <T source={"Send code"} /> </Button>
        </div>
        {problem}
        {onCancel ? (
          <p className="text-[13px]">
            <button type="button" className={linkButton} onClick={onCancel}>
               <T source={"Cancel"} /> </button>
          </p>
        ) : null}
      </div>
    );
  }

  return (
    <div className="grid min-w-0 gap-3 rounded-md border bg-card p-3">
      <div className="flex items-start gap-2.5">
        <Mail aria-hidden className="mt-px size-[18px] flex-none text-muted-foreground" />
        <p className="min-w-0">
           <T source={"We sent a 6-digit code to"} /> <strong className="font-semibold wrap-anywhere text-dc-strong">{sent.address}</strong>.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <CodeInput
          ref={boxes}
          value={code}
          onChange={(next) => {
            setCode(next);
            if (error) setError(null);
          }}
          onEnter={confirmCode}
          invalid={!!error}
          describedBy={error ? errorId : undefined}
        />
        <Button type="button" variant="blurple" disabled={confirm.isPending} onClick={confirmCode}>
          {confirm.isPending ? <Loader2 aria-hidden className="animate-spin" /> : null}
           <T source={"Confirm"} /> </Button>
      </div>
      {problem}
      <p className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px] text-muted-foreground">
        {left ? (
          <span className="text-dc-faint tabular-nums"><T source={"Resend in"} /> {countdown(left)}</span>
        ) : (
          <button type="button" className={linkButton} disabled={request.isPending} onClick={() => sendCode(sent.address)}>
             <T source={"Resend code"} /> </button>
        )}
        <span aria-hidden className="text-dc-faint">
          ·
        </span>
        <button
          type="button"
          className={linkButton}
          onClick={() => {
            // Back to the address, as it was: to fix a typo, or for another one.
            setAddress(sent.address);
            setSent(null);
            setError(null);
            requestAnimationFrame(() => input.current?.select());
          }}
        >
           <T source={"Use a different email"} /> </button>
      </p>
    </div>
  );
}

/** The time, again each second while `on`. */
function useNow(on: boolean) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [on]);
  return now;
}

/**
 * An email on file (Get help's state A): where the team replies, with Change; "From your Discord account" when it's
 * Discord's, or "Email confirmed." just after one was added.
 */
export function EmailOnFile({ email, confirmed, onChange, changeRef }: {
  email: MeEmail;
  confirmed: boolean;
  onChange: () => void;
  changeRef?: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  return (
    <div className="flex min-w-0 items-start gap-2.5 rounded-md border bg-card px-3 py-2.5 text-sm">
      <Mail aria-hidden className="mt-px size-[18px] flex-none text-muted-foreground" />
      <div className="min-w-0">
        <p>
           <T source={"We'll reply to"} /> <strong className="font-semibold wrap-anywhere text-dc-strong">{email.address}</strong>{" "}
          <span aria-hidden className="mx-0.5 text-dc-faint">
            ·
          </span>{" "}
          <button ref={changeRef} type="button" aria-label={t("Change email")} className={linkButton} onClick={onChange}>
             <T source={"Change"} /> </button>
        </p>
        {confirmed ? (
          <p role="status" className="mt-1 flex items-center gap-1.5 text-[13px] font-medium text-dc-green-text">
            <CircleCheck aria-hidden className="size-3.5" />
             <T source={"Email confirmed."} /> </p>
        ) : email.source === "discord" ? (
          <p className="mt-0.5 text-xs text-muted-foreground"><T source={"From your Discord account"} /></p>
        ) : null}
      </div>
    </div>
  );
}

/**
 * "Your email" (the account menu's Email item, and "Add an email for next time" after Get help): the address on file
 * with Change, or straight to adding one. `onCancel`: where Cancel goes when there's none on file yet.
 */
export function YourEmail({ me, onCancel }: { me: Me; onCancel?: () => void }) {
  const [adding, setAdding] = useState(!me.email);
  const [confirmed, setConfirmed] = useState(false);
  const change = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  useEffect(() => {
    if (adding || !back.current) return;
    back.current = false;
    change.current?.focus();
  }, [adding]);
  const done = () => {
    back.current = true;
    setAdding(false);
  };
  return (
    <>
      <div className="px-6 pt-[22px] pr-[52px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong"><T source={"Your email"} /></DialogTitle>
        <DialogDescription className="mt-1.5 text-sm text-muted-foreground"><T source={"Help replies and bot alerts go to this address."} /></DialogDescription>
      </div>
      <div className="grid min-h-0 gap-4 overflow-y-auto px-6 pt-[18px] pb-6 max-sm:px-4 max-sm:pt-4 max-sm:pb-5">
        {adding || !me.email ? (
          <EmailVerify
            onConfirmed={() => {
              setConfirmed(true);
              done();
            }}
            onCancel={me.email ? done : onCancel}
          />
        ) : (
          <EmailOnFile
            email={me.email}
            confirmed={confirmed}
            changeRef={change}
            onChange={() => {
              setConfirmed(false);
              setAdding(true);
            }}
          />
        )}
      </div>
    </>
  );
}
