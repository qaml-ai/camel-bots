import { Check, Info, Loader2, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { HELP_BLOCKING, HELP_TOPICS, type Bot, type HelpSent, type HelpTopic, type Me } from "@/api";
import { errorText, useBots, useMe, useSendHelp } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import {
  BLOCKING_LABELS, CAMELAI_INVITE, clientContext, counterText, DESCRIPTION_MAX, draftProblems, editDraft, forgetDraft, helpRequest, keepDraft, openDraft, readDraft, replyState,
  showCounter, TOPIC_LABELS, type HelpDraft,
} from "@/lib/help";
import { sessionStore } from "@/lib/kickoff";
import { statusLine } from "@/lib/status";
import { cn } from "@/lib/utils";
import { BotPicture } from "./bot-picture";
import { EmailOnFile, EmailVerify, linkButton, YourEmail } from "./email-verify";
import { InviteCard } from "./invite-card";

/**
 * Discord's modal: about 460px, a darker footer strip, and only its middle scrolls. `full`: full screen on phones, as
 * Discord mobile's are.
 */
export const modalContent = (full: boolean) =>
  cn(
    "flex max-h-[calc(100dvh-2rem)] flex-col gap-0 overflow-hidden rounded-[12px] border-input bg-popover p-0 shadow-[0_16px_48px_rgb(0_0_0/0.6)] sm:max-w-[460px]",
    full && "max-sm:inset-0 max-sm:h-dvh max-sm:max-h-none max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-none max-sm:border-0 max-sm:shadow-none",
  );
export const modalBody = "grid min-h-0 flex-1 content-start gap-4 overflow-y-auto px-6 pt-[18px] pb-6 max-sm:px-4 max-sm:pt-4 max-sm:pb-5";
export const modalFooter = "flex flex-none flex-wrap items-center justify-end gap-2 border-t bg-card px-6 py-4 max-sm:px-4 max-sm:pt-3.5 max-sm:pb-[max(14px,env(safe-area-inset-bottom))]";

/** The modal's ×, where Discord puts it. */
export function ModalClose({ disabled }: { disabled?: boolean }) {
  return (
    <DialogClose
      disabled={disabled}
      className="absolute top-[18px] right-[18px] grid size-6 place-items-center rounded-sm text-foreground opacity-70 transition-opacity outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none max-sm:top-4 max-sm:right-3"
    >
      <X aria-hidden className="size-4" />
      <span className="sr-only">Close</span>
    </DialogClose>
  );
}

/**
 * Get help (docs/discord-ui.md), from the rail: what it's about, which bot (`botId`, the one whose page is open, to start
 * with), how much it's blocking them, what's going on, and how the team will reply: to their email, or, without one, in
 * their camel-builder chat, with adding one right there. The draft is kept in this tab while it's closed (Cancel keeps
 * it); once sent, the modal says where the reply will come.
 */
export function GetHelpDialog({ open, onOpenChange, botId, returnFocus }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  botId: string | null;
  /** What opened it: the focus goes back there. */
  returnFocus?: RefObject<HTMLElement | null>;
}) {
  const me = useMe().data;
  // A request on its way can't be closed on: it would land with nobody to see where the reply comes.
  const busy = useRef(false);
  return (
    <Dialog open={open} onOpenChange={(next) => (next || !busy.current) && onOpenChange(next)}>
      {open && me ? (
        <HelpModal
          me={me}
          botId={botId}
          returnFocus={returnFocus}
          onBusy={(value) => {
            busy.current = value;
          }}
          onClose={() => onOpenChange(false)}
        />
      ) : null}
    </Dialog>
  );
}

function HelpModal({ me, botId, returnFocus, onBusy, onClose }: {
  me: Me;
  botId: string | null;
  returnFocus?: RefObject<HTMLElement | null>;
  onBusy: (busy: boolean) => void;
  onClose: () => void;
}) {
  const storage = sessionStore();
  const [draft, setDraft] = useState<HelpDraft>(() => openDraft(readDraft(storage), botId));
  const [sent, setSent] = useState<HelpSent | null>(null);
  // Sent again as a new request (its id was taken with other words): the draft sends that id from then on.
  const send = useSendHelp((requestId) => setDraft((current) => ({ ...current, requestId })));
  useEffect(() => onBusy(send.isPending), [send.isPending, onBusy]);
  useEffect(() => {
    if (!sent) keepDraft(storage, draft);
  }, [storage, draft, sent]);

  return (
    <DialogContent
      showCloseButton={false}
      // Only the × and Cancel close it: a click beside it would put the half-written request away.
      onInteractOutside={(event) => event.preventDefault()}
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        returnFocus?.current?.focus();
      }}
      className={modalContent(true)}
    >
      {sent ? (
        <Sent me={me} sent={sent} onDone={onClose} />
      ) : (
        <HelpForm
          me={me}
          draft={draft}
          sending={send.isPending}
          error={send.error ? errorText(send.error) : null}
          onChange={(patch) => setDraft((current) => editDraft(current, patch))}
          onSend={(request) =>
            send.mutate(request, {
              onSuccess: (result) => {
                forgetDraft(storage);
                setSent(result);
              },
              // It may have been stored all the same: sent again as it is, it's the same request.
              onError: () => setDraft((current) => ({ ...current, failed: true })),
            })
          }
          onCancel={onClose}
        />
      )}
      <ModalClose disabled={send.isPending} />
    </DialogContent>
  );
}

const NO_BOT = "none";
/** A select's box, as Discord's text fields are, ringed while its list is open; the list, as wide as the box, just under it. */
const selectBox =
  "h-9 w-full rounded-md px-3 text-sm text-foreground data-[placeholder]:text-muted-foreground data-[state=open]:border-ring data-[state=open]:ring-[3px] data-[state=open]:ring-ring/50";
const selectList = "rounded-md border-input shadow-[0_8px_24px_rgb(0_0_0/0.5)]";
/** With the list's own 4px nudge, 6px under the box. */
const listGap = 2;

function HelpForm({ me, draft, sending, error, onChange, onSend, onCancel }: {
  me: Me;
  draft: HelpDraft;
  sending: boolean;
  error: string | null;
  onChange: (patch: Partial<Pick<HelpDraft, "topic" | "botId" | "blocking" | "description">>) => void;
  onSend: (request: ReturnType<typeof helpRequest>) => void;
  onCancel: () => void;
}) {
  const id = useId();
  const bots = useBots();
  // What's missing shows once they've tried to send, and goes as it's filled in.
  const [tried, setTried] = useState(false);
  const problems = tried ? draftProblems(draft) : {};
  const topic = useRef<HTMLButtonElement>(null);
  const description = useRef<HTMLTextAreaElement>(null);
  // A bot deleted since the draft was written isn't in the list: none, then.
  const botValue = draft.botId && (!bots.data || bots.data.some((bot) => bot.id === draft.botId)) ? draft.botId : NO_BOT;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    setTried(true);
    const missing = draftProblems(draft);
    if (missing.topic || missing.description) {
      (missing.topic ? topic : description).current?.focus();
      return;
    }
    onSend(helpRequest({ ...draft, topic: draft.topic! }, clientContext(), bots.data?.map((bot) => bot.id)));
  };

  return (
    <>
      <div className="px-6 pt-[22px] pr-[52px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">Get help</DialogTitle>
        <DialogDescription className="mt-1.5 text-sm text-muted-foreground">Tell us what's going on and we'll take a look.</DialogDescription>
      </div>
      <form noValidate onSubmit={submit} aria-busy={sending} className="flex min-h-0 flex-1 flex-col">
        <div className={modalBody}>
          <InviteCard />
          <Field id={`${id}-topic`} label="What do you need help with?" required error={problems.topic}>
            <Select value={draft.topic ?? ""} onValueChange={(value) => onChange({ topic: value as HelpTopic })}>
              <SelectTrigger
                ref={topic}
                id={`${id}-topic`}
                aria-required
                aria-invalid={!!problems.topic || undefined}
                aria-describedby={problems.topic ? `${id}-topic-error` : undefined}
                className={selectBox}
              >
                <SelectValue placeholder="Make a selection" />
              </SelectTrigger>
              <SelectContent position="popper" sideOffset={listGap} className={selectList}>
                {HELP_TOPICS.map((value) => (
                  <SelectItem key={value} value={value}>
                    {TOPIC_LABELS[value]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <Field id={`${id}-bot`} label="Which bot?">
            <Select value={botValue} onValueChange={(value) => onChange({ botId: value === NO_BOT ? null : value })}>
              <SelectTrigger id={`${id}-bot`} className={selectBox}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent position="popper" sideOffset={listGap} className={cn(selectList, "max-h-[min(var(--radix-select-content-available-height),320px)]")}>
                {bots.data?.map((bot) => (
                  <SelectItem key={bot.id} value={bot.id}>
                    <BotChoice bot={bot} />
                    {bot.name}
                  </SelectItem>
                ))}
                {bots.data?.length ? <SelectSeparator className="bg-input" /> : null}
                <SelectItem value={NO_BOT}>
                  <span aria-hidden className="grid size-[22px] flex-none place-items-center rounded-full bg-secondary text-[13px] leading-none text-muted-foreground">
                    –
                  </span>
                  Not about a specific bot
                </SelectItem>
              </SelectContent>
            </Select>
          </Field>
          <fieldset className="min-w-0">
            <legend className="mb-1.5 text-sm leading-[1.2] font-medium">
              How much is this blocking you?<span aria-hidden className="text-destructive"> *</span>
            </legend>
            <div className="grid gap-1.5">
              {HELP_BLOCKING.map((value) => (
                <label
                  key={value}
                  className="flex cursor-pointer items-center gap-2.5 rounded-md border border-border bg-white/[3%] px-3 py-[9px] text-sm text-foreground transition-colors hover:bg-white/[5%] has-checked:border-input has-checked:bg-white/[7%] has-checked:text-dc-strong has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring"
                >
                  <input type="radio" name={`${id}-blocking`} value={value} checked={draft.blocking === value} onChange={() => onChange({ blocking: value })} className="peer sr-only" />
                  <span aria-hidden className="size-5 flex-none rounded-full border-2 border-muted-foreground peer-checked:border-0 peer-checked:bg-[radial-gradient(circle,#fff_0_3.5px,var(--brand)_4.5px)]" />
                  {BLOCKING_LABELS[value]}
                </label>
              ))}
            </div>
          </fieldset>
          <Field id={`${id}-description`} label="What's going on?" required error={problems.description}>
            <Textarea
              ref={description}
              id={`${id}-description`}
              value={draft.description}
              maxLength={DESCRIPTION_MAX}
              rows={4}
              aria-required
              aria-invalid={!!problems.description || undefined}
              aria-describedby={problems.description ? `${id}-description-error` : undefined}
              placeholder="What happened, and what did you expect? If a bot is acting up, tell us what you typed in Discord and what it did."
              onChange={(event) => onChange({ description: event.target.value })}
              className="max-h-[min(40dvh,320px)] min-h-[92px] rounded-md text-sm leading-[1.45]"
            />
            {showCounter(draft.description) ? <p className="justify-self-end text-xs text-muted-foreground tabular-nums">{counterText(draft.description)}</p> : null}
          </Field>
          <ReplyHow me={me} />
        </div>
        {error ? (
          <p role="alert" className="flex-none border-t px-6 py-3 text-sm text-dc-red-text max-sm:px-4">
            {error}
          </p>
        ) : null}
        <div className={modalFooter}>
          <Button type="button" variant="text-link" className="px-3" onClick={onCancel}>
            Cancel
          </Button>
          <Button type="submit" variant="blurple" disabled={sending}>
            {sending ? <Loader2 aria-hidden className="animate-spin" /> : null}
            Send request
          </Button>
        </div>
      </form>
    </>
  );
}

/** A labelled field: a red * when it's required, and why it can't be sent yet under it. */
function Field({ id, label, required, error, children }: { id: string; label: string; required?: boolean; error?: string; children: ReactNode }) {
  return (
    <div className="grid min-w-0 gap-1.5">
      <Label htmlFor={id} className="block leading-[1.2] text-foreground">
        {label}
        {required ? <span aria-hidden className="text-destructive"> *</span> : null}
      </Label>
      {children}
      {error ? (
        <p id={`${id}-error`} className="text-[13px] text-dc-red-text">
          {error}
        </p>
      ) : null}
    </div>
  );
}

/** A bot in the list: its picture, with its status dot when it has one (green live, yellow needs you). */
function BotChoice({ bot }: { bot: Bot }) {
  const { dot } = statusLine(bot);
  return (
    <span aria-hidden className="relative flex-none">
      <BotPicture picture={bot.app?.avatarUrl} emoji={bot.avatarEmoji} className="size-[22px] text-[22px]" />
      {dot ? <span data-dot={dot} className={cn("absolute -right-[3px] -bottom-[3px] size-2.5 rounded-full border-2 border-popover", dot === "green" ? "bg-success" : "bg-warning")} /> : null}
    </span>
  );
}

/**
 * "How we'll reply": to the email on file (A); without one, in the camel-builder chat, with Add email (B); or adding
 * one with a code, right here (C). The request sends in all three. After Cancel or Confirm, the focus goes back to the
 * button that started it.
 */
function ReplyHow({ me }: { me: Me }) {
  const id = useId();
  const [adding, setAdding] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const start = useRef<HTMLButtonElement>(null);
  const back = useRef(false);
  useEffect(() => {
    if (adding || !back.current) return;
    back.current = false;
    start.current?.focus();
  }, [adding]);
  const stop = () => {
    back.current = true;
    setAdding(false);
  };
  const state = replyState(me.email, adding);
  return (
    <div role="group" aria-labelledby={id} className="grid min-w-0 gap-1.5">
      <p id={id} className="text-sm leading-[1.2] font-medium">
        How we'll reply
      </p>
      {state === "adding" ? (
        <EmailVerify
          onConfirmed={() => {
            setConfirmed(true);
            stop();
          }}
          onCancel={stop}
        />
      ) : state === "email" ? (
        <EmailOnFile
          email={me.email!}
          confirmed={confirmed}
          changeRef={start}
          onChange={() => {
            setConfirmed(false);
            setAdding(true);
          }}
        />
      ) : (
        <NoEmail addRef={start} onAdd={() => setAdding(true)} />
      )}
    </div>
  );
}

/** State B: no email, and the request still sends; the reply comes in the camel-builder chat. */
function NoEmail({ onAdd, addRef }: { onAdd: () => void; addRef: RefObject<HTMLButtonElement | null> }) {
  return (
    <div className="grid gap-2.5 rounded-md border border-brand/35 bg-brand/10 p-3 text-sm">
      <div className="flex items-start gap-2.5">
        <Info aria-hidden className="mt-px size-[18px] flex-none text-dc-blurple-text" />
        <div className="min-w-0">
          <p>
            <strong className="font-semibold text-dc-strong">Want a reply by email?</strong> Add and confirm an email before you send.
          </p>
          <p className="mt-1 text-[13px] text-muted-foreground">
            Otherwise we'll answer in your camel-builder chat, and you can always find us in the{" "}
            <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className={linkButton}>
              camelAI Discord
            </a>
            .
          </p>
        </div>
      </div>
      <Button ref={addRef} type="button" variant="grey" size="sm" className="ml-7 justify-self-start" onClick={onAdd}>
        Add email
      </Button>
    </div>
  );
}

/**
 * Sent: where the reply will come (the email it was copied to, or the camel-builder chat), its request ID, and the
 * camelAI Discord. Without an email, "Add an email for next time" opens "Your email" in its place.
 */
function Sent({ me, sent, onDone }: { me: Me; sent: HelpSent; onDone: () => void }) {
  const [adding, setAdding] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const link = useRef<HTMLButtonElement>(null);
  const returning = useRef(false);
  // Its words take the focus as it shows, so they're read out; back from adding an email, the link that opened it.
  useEffect(() => {
    if (adding) return;
    if (returning.current) link.current?.focus();
    else body.current?.focus();
    returning.current = false;
  }, [adding]);

  if (adding) {
    return (
      <>
        <YourEmail
          me={me}
          onCancel={() => {
            returning.current = true;
            setAdding(false);
          }}
        />
        <div className={modalFooter}>
          <Button type="button" variant="blurple" onClick={onDone}>
            Done
          </Button>
        </div>
      </>
    );
  }
  const id = <strong className="font-mono font-semibold tracking-[0.03em] whitespace-nowrap text-dc-strong">{sent.id}</strong>;
  return (
    <>
      <div ref={body} tabIndex={-1} className="grid min-h-0 flex-1 content-start justify-items-center overflow-y-auto px-6 pt-[34px] pb-6 text-center outline-none max-sm:px-4">
        <span aria-hidden className="grid size-14 place-items-center rounded-full bg-success text-white">
          <Check strokeWidth={3} className="size-[30px]" />
        </span>
        <DialogTitle className="mt-4 mb-2 text-[22px] leading-tight font-semibold text-dc-strong">Request sent</DialogTitle>
        <DialogDescription asChild>
          {sent.replyEmail ? (
            <p className="max-w-[390px] text-sm text-foreground">
              We emailed a copy to <strong className="font-semibold wrap-anywhere text-dc-strong">{sent.replyEmail}</strong>. We usually reply within a few hours on
              business days. Reply to that email to add anything.
            </p>
          ) : (
            <p className="max-w-[390px] text-sm text-foreground">
              The team has it. You don't have an email on your account, so we'll reply in your <strong className="font-semibold text-dc-strong">camel-builder chat</strong>.
              For the fastest help, join the <strong className="font-semibold text-dc-strong">camelAI Discord</strong> and mention request ID {id}.
            </p>
          )}
        </DialogDescription>
        {sent.replyEmail ? <p className="mt-3.5 inline-flex items-center gap-2 rounded-md border bg-card px-2.5 py-[5px] text-[13px] text-muted-foreground">Request ID {id}</p> : null}
        <InviteCard className="mt-[22px] w-full" />
      </div>
      <div className={cn(modalFooter, !sent.replyEmail && "justify-between")}>
        {sent.replyEmail ? null : (
          <button ref={link} type="button" className={cn(linkButton, "text-sm")} onClick={() => setAdding(true)}>
            Add an email for next time
          </button>
        )}
        <Button type="button" variant="blurple" onClick={onDone}>
          Done
        </Button>
      </div>
    </>
  );
}
