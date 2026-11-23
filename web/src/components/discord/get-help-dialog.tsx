import { Check, Info, Loader2, X } from "lucide-react";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from "react";
import { HELP_BLOCKING, HELP_TOPICS, type Bot, type HelpBlocking, type HelpSent, type HelpTopic, type Me } from "@/api";
import { errorText, useBots, useMe, useSendHelp } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Label } from "@/components/ui/label";
import { RadioGroup, Select, SelectField, SelectList, SelectOption, SelectRoot, SelectSeparator } from "@/components/discord/controls";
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
import { modalBody, modalContent, modalFooter } from "./modal";

import {T, useI18n} from "@/i18n";

export { modalBody, modalContent, modalFooter };

/** The modal's ×, where Discord puts it, and the app's one cross (ModalX's): 24px, Discord's softer grey, brighter on hover. */
export function ModalClose({ disabled }: { disabled?: boolean }) {
  return (
    <DialogClose
      disabled={disabled}
      className="absolute top-3.5 right-3.5 grid size-8 place-items-center rounded-sm text-dc-subtle transition-colors hover:text-dc-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none max-sm:top-3 max-sm:right-2"
    >
      <X aria-hidden className="size-6" />
      <span className="sr-only"><T source={"Close"} /></span>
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

function HelpForm({ me, draft, sending, error, onChange, onSend, onCancel }: {
  me: Me;
  draft: HelpDraft;
  sending: boolean;
  error: string | null;
  onChange: (patch: Partial<Pick<HelpDraft, "topic" | "botId" | "blocking" | "description">>) => void;
  onSend: (request: ReturnType<typeof helpRequest>) => void;
  onCancel: () => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const bots = useBots();
  // What's missing shows once they've tried to send, and goes as it's filled in.
  const [tried, setTried] = useState(false);
  const problems = tried ? draftProblems(draft) : {};
  const description = useRef<HTMLTextAreaElement>(null);
  const topic = useRef<HTMLButtonElement>(null);
  // A bot deleted since the draft was written isn't in the list: none, then.
  const botValue = draft.botId && (!bots.data || bots.data.some((bot) => bot.id === draft.botId)) ? draft.botId : NO_BOT;
  const chosenBot = bots.data?.find((bot) => bot.id === botValue);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (sending) return;
    setTried(true);
    const missing = draftProblems(draft);
    if (missing.topic || missing.description) {
      if (missing.topic) topic.current?.focus();
      else description.current?.focus();
      return;
    }
    onSend(helpRequest({ ...draft, topic: draft.topic! }, clientContext(), bots.data?.map((bot) => bot.id)));
  };

  return (
    <>
      <div className="px-6 pt-[22px] pr-[52px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12">
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong"><T source={"Get help"} /></DialogTitle>
        <DialogDescription className="mt-1.5 text-sm text-muted-foreground"><T source={"Tell us what's going on and we'll take a look."} /></DialogDescription>
      </div>
      <form noValidate onSubmit={submit} aria-busy={sending} className="flex min-h-0 flex-1 flex-col">
        <div className={modalBody}>
          <InviteCard />
          <Field id={`${id}-topic`} label={t("What do you need help with?")} required error={problems.topic}>
            <Select
              ref={topic}
              id={`${id}-topic`}
              size="lg"
              value={draft.topic ?? ""}
              placeholder={t("Make a selection")}
              required
              invalid={!!problems.topic}
              describedBy={problems.topic ? `${id}-topic-error` : undefined}
              choices={HELP_TOPICS.map((value) => ({ value, label: t(TOPIC_LABELS[value]) }))}
              onChange={(value) => onChange({ topic: value as HelpTopic })}
            />
          </Field>
          <Field id={`${id}-bot`} label={t("Which bot?")}>
            {/* Its own parts: each line has the bot's picture, and "Not about a specific bot" sits apart at the end. */}
            <SelectRoot value={botValue} onChange={(value) => onChange({ botId: value === NO_BOT ? null : value })}>
              <SelectField id={`${id}-bot`} size="lg">
                {botValue === NO_BOT ? <NoBotLine /> : chosenBot ? <BotLine bot={chosenBot} /> : null}
              </SelectField>
              <SelectList size="lg">
                {bots.data?.map((bot) => (
                  <SelectOption key={bot.id} value={bot.id} size="lg">
                    <BotLine bot={bot} />
                  </SelectOption>
                ))}
                {bots.data?.length ? <SelectSeparator /> : null}
                <SelectOption value={NO_BOT} size="lg">
                  <NoBotLine />
                </SelectOption>
              </SelectList>
            </SelectRoot>
          </Field>
          <div className="grid min-w-0 gap-1.5">
            <p id={`${id}-blocking`} className="text-sm leading-[1.2] font-medium">
              {/* No red star: it always has an answer (it starts on one). */}
              <T source={"How much is this blocking you?"} />
            </p>
            <RadioGroup
              aria-labelledby={`${id}-blocking`}
              name={`${id}-blocking`}
              value={draft.blocking}
              choices={HELP_BLOCKING.map((value) => ({ value, label: t(BLOCKING_LABELS[value]) }))}
              onChange={(value) => onChange({ blocking: value as HelpBlocking })}
            />
          </div>
          <Field id={`${id}-description`} label={t("What's going on?")} required error={problems.description}>
            <Textarea
              ref={description}
              id={`${id}-description`}
              value={draft.description}
              maxLength={DESCRIPTION_MAX}
              rows={4}
              aria-required
              aria-invalid={!!problems.description || undefined}
              aria-describedby={problems.description ? `${id}-description-error` : undefined}
              placeholder={t("What happened, and what did you expect? If a bot is acting up, tell us what you typed in Discord and what it did.")}
              onChange={(event) => onChange({ description: event.target.value })}
              // The same field as the drop-downs above it (and Report's text box): Discord's field colour, 8px corners, 16px words.
              className="max-h-[min(40dvh,320px)] min-h-[92px] rounded-[8px] bg-dc-field text-base leading-[1.375] md:text-base dark:bg-dc-field"
            />
            {showCounter(draft.description) ? <p className="justify-self-end text-xs text-muted-foreground tabular-nums">{counterText(draft.description, locale)}</p> : null}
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
             <T source={"Cancel"} /></Button>
          <Button type="submit" variant="blurple" disabled={sending}>
            {sending ? <Loader2 aria-hidden className="animate-spin" /> : null}
             <T source={"Send request"} /></Button>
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

/** A bot's line in "Which bot?", on the field and in its list: its picture, then its name. */
function BotLine({ bot }: { bot: Bot }) {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <BotChoice bot={bot} />
      <span className="min-w-0 truncate">{bot.name}</span>
    </span>
  );
}

/** "Not about a specific bot", after a dash where a bot's picture would be. */
function NoBotLine() {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <span aria-hidden className="grid size-[22px] flex-none place-items-center rounded-full bg-secondary text-[13px] leading-none text-muted-foreground">
        –
      </span>
      <span className="min-w-0 truncate"><T source={"Not about a specific bot"} /></span>
    </span>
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
         <T source={"How we'll reply"} /></p>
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
            <strong className="font-semibold text-dc-strong"><T source={"Want a reply by email?"} /></strong>  <T source={"Add and confirm an email before you send."} /></p>
          <p className="mt-1 text-[13px] text-muted-foreground">
             <T source={"Otherwise we'll answer in your camel-builder chat, and you can always find us in the"} />{" "}
            <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className={linkButton}>
               <T source={"camelAI Discord"} /></a>
            .
          </p>
        </div>
      </div>
      <Button ref={addRef} type="button" variant="grey" size="sm" className="ml-7 justify-self-start" onClick={onAdd}>
         <T source={"Add email"} /></Button>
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
             <T source={"Done"} /></Button>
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
        <DialogTitle className="mt-4 mb-2 text-[22px] leading-tight font-semibold text-dc-strong"><T source={"Request sent"} /></DialogTitle>
        <DialogDescription asChild>
          {sent.replyEmail ? (
            <p className="max-w-[390px] text-sm text-foreground">
               <T source={"We emailed a copy to"} /> <strong className="font-semibold wrap-anywhere text-dc-strong">{sent.replyEmail}</strong><T source={". We usually reply within a few hours on business days. Reply to that email to add anything."} /></p>
          ) : (
            <p className="max-w-[390px] text-sm text-foreground">
               <T source={"The team has it. You don't have an email on your account, so we'll reply in your"} /> <strong className="font-semibold text-dc-strong"><T source={"camel-builder chat"} /></strong><T source={". For the fastest help, join the"} /> <strong className="font-semibold text-dc-strong"><T source={"camelAI Discord"} /></strong>  <T source={"and mention request ID"} /> {id}.
            </p>
          )}
        </DialogDescription>
        {sent.replyEmail ? <p className="mt-3.5 inline-flex items-center gap-2 rounded-md border bg-card px-2.5 py-[5px] text-[13px] text-muted-foreground"><T source={"Request ID"} /> {id}</p> : null}
        <InviteCard className="mt-[22px] w-full" />
      </div>
      <div className={cn(modalFooter, !sent.replyEmail && "justify-between")}>
        {sent.replyEmail ? null : (
          <button ref={link} type="button" className={cn(linkButton, "text-sm")} onClick={() => setAdding(true)}>
             <T source={"Add an email for next time"} /></button>
        )}
        <Button type="button" variant="blurple" onClick={onDone}>
           <T source={"Done"} /></Button>
      </div>
    </>
  );
}
