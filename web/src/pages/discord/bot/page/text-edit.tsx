import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useDeferredValue, useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { normalizePublicText, PUBLIC_TEXT_MAX, publicTextChars } from "@shared/bot-legal";
import { api, type Bot } from "@/api";
import type { PublicLink, PublicTextKind } from "@/api/types";
import { errorText } from "@/api/queries";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { modalHead } from "@/components/discord/modal-x";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useI18n } from "@/i18n";
import { cn } from "@/lib/utils";
import { publicTextKey, readyMadeText } from "@/pages/public-bot-text";
import { ModalX } from "../people";
import { Confirm, publicLinkKey } from "../public-link";

/** The counter shows from here on: near the cap, not while people write. */
export const COUNT_FROM = 18_000;

/**
 * How long the server will count a text (src/api/public-links.ts setText): its characters once cleaned up, or, past
 * twice the cap, as it is (the server refuses those before cleaning them).
 */
export function textLength(text: string) {
  return text.length > 2 * PUBLIC_TEXT_MAX ? text.length : publicTextChars(normalizePublicText(text));
}

/**
 * An owner's Terms of Service or Privacy Policy, edited in the app's modal (the Report window's look): the text they
 * wrote, or the ready-made one in their language to start from. Plain text, up to 20,000 characters (a counter shows
 * near it); Save, Cancel, and "Use the ready-made one" once they've written their own (that deletes theirs). The
 * server's refusals show in the window. Its owner only (the card is theirs alone, pages/discord/bot/page/link-card.tsx).
 */
export function TextEditDialog({ bot, code, kind, edited, open, onClose }: {
  bot: Pick<Bot, "id" | "name">;
  /** The page's code: the text, and the facts its ready-made one needs, come from the page strangers read. */
  code: string;
  kind: PublicTextKind;
  edited: boolean;
  open: boolean;
  onClose: () => void;
}) {
  const { t, number } = useI18n();
  const client = useQueryClient();
  const title = kind === "terms" ? t("Terms of Service") : t("Privacy Policy");
  // Read fresh each time the window opens: what strangers see now.
  const current = useQuery({ queryKey: publicTextKey(code, kind), queryFn: () => api.publicBotText(code, kind), enabled: open, retry: false, staleTime: 0 });
  const start = current.data ? current.data.text ?? readyMadeText(kind, current.data, t) : null;
  const [draft, setDraft] = useState<string | null>(null);
  const [confirming, setConfirming] = useState(false);
  const text = draft ?? start ?? "";
  const counted = textLength(useDeferredValue(text));
  const over = counted > PUBLIC_TEXT_MAX;
  const changed = draft !== null && draft !== start;
  const fieldId = useId();
  const store = (fresh: PublicLink) => {
    client.setQueryData(publicLinkKey(bot.id), fresh);
    // Gone, not only stale: opened again, the window waits for what's saved rather than showing the text from before.
    client.removeQueries({ queryKey: publicTextKey(code, kind) });
  };
  const close = () => {
    setDraft(null);
    setConfirming(false);
    save.reset();
    reset.reset();
    onClose();
  };
  const save = useMutation({
    mutationFn: () => api.setPublicText(bot.id, kind, text),
    onSuccess: (fresh) => {
      store(fresh);
      close();
      toast.success(kind === "terms" ? t("Terms of Service saved") : t("Privacy Policy saved"));
    },
  });
  const reset = useMutation({
    mutationFn: () => api.setPublicText(bot.id, kind, null),
    // Refused: the window says why.
    onError: () => setConfirming(false),
    onSuccess: (fresh) => {
      store(fresh);
      close();
      toast.success(kind === "terms" ? t("The ready-made Terms of Service are back") : t("The ready-made Privacy Policy is back"));
    },
  });
  // A window opened again starts from what's saved, not from what was typed and canceled.
  useEffect(() => {
    if (!open) setDraft(null);
  }, [open]);
  const busy = save.isPending || reset.isPending;
  const failed = save.error ?? reset.error;
  // Typed but not saved: only Cancel or the × closes it, never a click beside it or Escape.
  const hold = (event: Event) => {
    if (changed || busy) event.preventDefault();
  };
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !busy && close()}>
      <DialogContent showCloseButton={false} onInteractOutside={hold} onEscapeKeyDown={hold} className={cn(modalContent(true), "sm:max-w-[640px]")}>
        <div className={modalHead}>
          <DialogTitle className="text-xl leading-tight font-semibold wrap-anywhere text-dc-strong">{t("Edit {page}", { page: title })}</DialogTitle>
          <DialogDescription asChild>
            <div className="mt-1.5 grid gap-1 text-sm text-pretty text-muted-foreground">
              <p>{t("Anyone can read this. It shows as plain text, with no links. A short line on its own becomes a heading.")}</p>
              <p>{t("Your link stays the same, and changes show on it right away. You're responsible for what you write here.")}</p>
              <p>{t("The ready-made one updates itself when you publish changes. You can go back to it anytime.")}</p>
            </div>
          </DialogDescription>
        </div>
        <div className={cn(modalBody, "max-sm:flex max-sm:flex-col")}>
          {current.isError ? (
            <div role="alert" className="grid justify-items-start gap-2 text-sm">
              <p className="text-dc-red-text">{errorText(current.error)}</p>
              <Button type="button" size="sm" variant="grey" onClick={() => void current.refetch()}>{t("Try again")}</Button>
            </div>
          ) : start === null ? (
            <div aria-busy="true" className="grid gap-2 max-sm:min-h-40 max-sm:flex-1">
              <span className="sr-only">{t("Loading…")}</span>
              <Skeleton className="h-[min(440px,50dvh)] w-full rounded-[8px] max-sm:h-full" />
            </div>
          ) : (
            <div className="grid gap-1.5 max-sm:min-h-40 max-sm:flex-1 max-sm:grid-rows-[minmax(0,1fr)_auto]">
              <label htmlFor={fieldId} className="sr-only">{title}</label>
              <Textarea
                id={fieldId}
                value={text}
                onChange={(event) => setDraft(event.target.value)}
                disabled={busy}
                spellCheck
                aria-invalid={over || undefined}
                aria-describedby={`${fieldId}-count`}
                // 16px on a phone, as the app's other fields: smaller, and an iPhone zooms the page in.
                className="h-[min(440px,50dvh)] resize-none rounded-[8px] bg-dc-field text-sm leading-5 [field-sizing:fixed] max-sm:h-full max-sm:min-h-40 max-sm:text-base max-sm:leading-6 dark:bg-dc-field"
              />
              {/* Quiet until it nears the cap, and no room kept for it till then; past it, what to do. */}
              <p id={`${fieldId}-count`} aria-live="polite" className={cn("text-right text-[13px] leading-[18px] empty:hidden", over ? "text-dc-red-text" : "text-muted-foreground")}>
                {over
                  ? t("Shorten it to {max} characters. It has {count}.", { max: number(PUBLIC_TEXT_MAX), count: number(counted) })
                  : counted >= COUNT_FROM ? t("{count} of {max} characters", { count: number(counted), max: number(PUBLIC_TEXT_MAX) }) : null}
              </p>
            </div>
          )}
          {failed ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(failed)}</p> : null}
        </div>
        <div className={modalFooter}>
          {edited ? (
            <Button variant="text-link" className="mr-auto px-0 max-sm:mr-0" disabled={busy || current.isError} onClick={() => setConfirming(true)}>
              {t("Use the ready-made one")}
            </Button>
          ) : null}
          <Button variant="text-link" disabled={busy} onClick={close}>{t("Cancel")}</Button>
          <Button variant="blurple" className="min-w-24" disabled={!changed || over || counted === 0 || busy} onClick={() => save.mutate()}>{t("Save")}</Button>
        </div>
        <ModalX />
      </DialogContent>
      {/* Their text is deleted, with no copy kept: asked first. */}
      <Confirm
        open={confirming}
        busy={reset.isPending}
        danger
        title={t("Go back to the ready-made one?")}
        line={t("Your text is deleted. The ready-made one takes its place.")}
        action={t("Use the ready-made one")}
        onConfirm={() => reset.mutate()}
        onClose={() => setConfirming(false)}
      />
    </Dialog>
  );
}
