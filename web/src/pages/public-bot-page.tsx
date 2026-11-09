import { useMutation, useQuery } from "@tanstack/react-query";
import { Flag, Link2Off } from "lucide-react";
import { useEffect, useId, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, ApiError } from "@/api";
import { PUBLIC_REPORT_REASONS, type PublicBot, type PublicReportReason } from "@/api/types";
import { errorText } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { modalHead } from "@/components/discord/modal-x";
import { ModalX } from "@/pages/discord/bot/people";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { pictureColor } from "@/lib/create-flow";
import { cn } from "@/lib/utils";
import { useI18n } from "@/i18n";

/** How many commands show before "and N more". */
const COMMANDS_SHOWN = 6;

/**
 * A bot's link anyone can post (`/b/<code>`, docs/design/public-add-link.md), as Discord shows an app before you add
 * it: one card in the middle with its picture, name, what it does, its commands and what it asks for, then Add to
 * server (Discord's own screen picks the server, then camelBots the channel). No sign-in, and nothing about its maker.
 */
export function PublicBotPage({ code }: { code: string }) {
  const { t } = useI18n();
  const found = useQuery({ queryKey: ["public-bots", code], queryFn: () => api.publicBot(code), retry: false });
  const [reporting, setReporting] = useState(false);
  const name = found.data?.bot.name;
  useEffect(() => {
    if (name) document.title = t("Add {name} to Discord", { name });
  }, [name, t]);

  let card: ReactNode;
  if (found.isError) {
    const off = found.error instanceof ApiError && found.error.status === 404;
    card = off ? (
      <>
        <span aria-hidden className="mb-4 grid size-16 place-items-center rounded-full bg-secondary text-dc-subtle"><Link2Off className="size-7" /></span>
        <h1 className={title}>{t("This link doesn't work anymore")}</h1>
        <p className="mt-2 text-[15px] text-pretty text-muted-foreground">{t("Ask whoever posted it for a new one.")}</p>
        <Button asChild variant="blurple" className={cn(wide, "mt-6")}><a href="/new?ref=public-link-off">{t("Make your own bot")}</a></Button>
      </>
    ) : (
      <>
        <p role="alert" className="text-sm text-dc-red-text">{errorText(found.error)}</p>
        <Button variant="grey" className={cn(wide, "mt-6")} onClick={() => void found.refetch()}>{t("Try again")}</Button>
      </>
    );
  } else if (!found.data) {
    card = <p aria-busy="true" className="py-10 text-sm text-muted-foreground">{t("Loading…")}</p>;
  } else {
    card = <BotCard data={found.data} onReport={() => setReporting(true)} />;
  }
  // Discord's invite card: 480px in the middle; on a phone, the whole screen with 16px sides.
  return (
    <main className="grid min-h-dvh place-items-center bg-background px-4 py-8 max-sm:p-0">
      <div
        aria-live="polite"
        className="grid w-full max-w-[480px] justify-items-center rounded-[12px] border border-input bg-popover px-8 py-8 text-center shadow-[0_16px_48px_rgb(0_0_0/0.6)] max-sm:min-h-dvh max-sm:max-w-none max-sm:content-center max-sm:rounded-none max-sm:border-0 max-sm:px-4 max-sm:shadow-none"
      >
        {card}
      </div>
      {found.data ? <ReportDialog code={code} name={found.data.bot.name} open={reporting} onClose={() => setReporting(false)} /> : null}
    </main>
  );
}

function BotCard({ data, onReport }: { data: PublicBot; onReport: () => void }) {
  const { t } = useI18n();
  const { bot } = data;
  // What it asks for beyond reading and sending in its channels, by capability (src/discord/public-consent.ts).
  const words: Record<string, string> = {
    moderation: t("Ban, kick and time out members"), roles: t("Give and take roles"), channels: t("Make channels and threads"),
    messages: t("Delete messages"), manageChannels: t("Change and delete channels"), manageRoles: t("Change and delete roles"),
    audit: t("Read the audit log"), invites: t("See the server's invites"), listen: t("Listen in voice channels"),
    speak: t("Speak in voice channels"), joinServers: t("Add people to servers"), mentionEveryone: t("Mention @everyone"),
    moveMembers: t("Move members in voice"), manageExpressions: t("Manage emojis and stickers"), pins: t("Pin messages"),
    scheduledEvents: t("Make scheduled events"), manageEvents: t("Change scheduled events"), history: t("Read message history"),
    members: t("See the member list"), presence: t("See who's online"), recordVoice: t("Record voice"),
    reactions: t("See reactions"), edits: t("See edited and deleted messages"), voice: t("See who joins voice channels"),
    boosts: t("See server boosts"), playAudio: t("Play audio in voice"), mentionRoles: t("Mention roles"),
    robloxRanks: t("Change Roblox ranks"), erlcCommands: t("Run ER:LC commands"),
  };
  const asked = bot.asks.map((name) => words[name]).filter((value): value is string => !!value);
  const [all, setAll] = useState(false);
  const shown = all ? bot.commands : bot.commands.slice(0, COMMANDS_SHOWN);
  const more = bot.commands.length - shown.length;
  return (
    <>
      <BotPicture picture={bot.picture} emoji={bot.avatarEmoji ?? "🤖"} color={pictureColor(bot.avatarEmoji ?? "🤖", bot.avatarColor)} className="mb-4 size-20 text-[80px]" />
      <h1 className={title}>{bot.name}</h1>
      <p className="mt-1 text-sm text-muted-foreground">{t("A Discord bot made with camelBots")}</p>
      {bot.about ? <p className="mt-4 text-[15px] text-pretty whitespace-pre-line text-dc-text">{bot.about}</p> : null}

      {bot.commands.length ? (
        <Section heading={t("Commands")}>
          <ul className="grid gap-3">
            {shown.map((command) => (
              <li key={command.name} className="grid">
                <code className="font-mono text-[13px] text-dc-strong">{command.name}</code>
                {command.description ? <span className="text-[13px] leading-[18px] text-muted-foreground">{command.description}</span> : null}
              </li>
            ))}
          </ul>
          {more > 0 ? (
            <button type="button" onClick={() => setAll(true)} className="justify-self-start rounded-sm text-[13px] text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {more === 1 ? t("Show 1 more") : t("Show {count} more", { count: String(more) })}
            </button>
          ) : null}
        </Section>
      ) : null}

      <Section heading={t("In your server")}>
        <p>{t("It reads and sends messages in the channels you pick.")}</p>
        {asked.length ? (
          <>
            <p>{t("If you allow it on Discord's screen, it can also")}</p>
            <ul className="grid list-disc gap-0.5 pl-5">{asked.map((words) => <li key={words}>{words}</li>)}</ul>
          </>
        ) : null}
        <p>{withCommand(t("It's free for your server. To take it out, use {command} in its channel."))}</p>
        <p className="text-muted-foreground">{t("Its maker can see what it reads there.")}</p>
      </Section>

      <div className="mt-6 grid w-full gap-2">
        <Button asChild variant="blurple" className={wide}>
          <a href={`/b/${encodeURIComponent(data.code)}/add`}>{t("Add to server")}</a>
        </Button>
        <p className="text-[13px] text-muted-foreground">{t("You need Manage Server. Discord's screen says camelBot, the app {name} runs in. Then you pick a channel.", { name: bot.name })}</p>
      </div>
      <div className="mt-6 flex w-full flex-wrap items-center justify-between gap-3 border-t pt-4 text-[13px]">
        <a href={`/b/${encodeURIComponent(data.code)}/make`} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">{t("Make your own bot")}</a>
        <button type="button" onClick={onReport} className="inline-flex items-center gap-1.5 rounded-sm text-muted-foreground hover:text-dc-strong hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          <Flag aria-hidden className="size-3.5" />
          {t("Report")}
        </button>
      </div>
    </>
  );
}

/** A sentence with `{command}` in it: /camel remove there, as the commands above show theirs, never broken across lines. */
function withCommand(sentence: string) {
  const [before, after] = sentence.split("{command}");
  return (
    <>
      {before}
      <code className="font-mono text-[13px] whitespace-nowrap text-dc-strong">/camel remove</code>
      {after}
    </>
  );
}

/** One of the card's parts, left-aligned under a small heading, as Discord's app card lists what an app can do. */
function Section({ heading, children }: { heading: string; children: ReactNode }) {
  return (
    <section className="mt-5 grid w-full gap-2 rounded-[8px] bg-card px-4 py-3 text-left text-sm text-dc-text">
      <h2 className="text-xs font-bold tracking-[0.02em] text-dc-subtle uppercase">{heading}</h2>
      {children}
    </section>
  );
}


/** Report: one reason, a few words if they like. Nothing about who sent it is kept. */
function ReportDialog({ code, name, open, onClose }: { code: string; name: string; open: boolean; onClose: () => void }) {
  const { t } = useI18n();
  const [reason, setReason] = useState<PublicReportReason | null>(null);
  const [detail, setDetail] = useState("");
  const group = useId();
  const reasons: Record<PublicReportReason, string> = {
    spam: t("Spam"),
    scam: t("A scam or a fake giveaway"),
    harmful: t("Hateful or harmful"),
    impersonation: t("Pretends to be someone else"),
    other: t("Something else"),
  };
  const close = () => {
    setReason(null);
    setDetail("");
    onClose();
  };
  const send = useMutation({
    mutationFn: () => api.reportPublicBot(code, { reason: reason!, ...(detail.trim() ? { detail: detail.trim() } : {}) }),
    onSuccess: () => {
      close();
      toast.success(t("Thanks. The camelBots team will look at it."));
    },
  });
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !send.isPending && close()}>
      <DialogContent showCloseButton={false} className={cn(modalContent(true), "sm:max-w-[440px]")}>
        <div className={modalHead}>
          <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{t("Report {name}", { name })}</DialogTitle>
          <DialogDescription className="mt-1.5 text-sm text-muted-foreground">{t("Reports go to the camelBots team, not {name}'s maker.", { name })}</DialogDescription>
        </div>
        <div className={modalBody}>
          <fieldset className="grid gap-1.5">
            <legend className="mb-1.5 text-xs font-bold tracking-[0.02em] text-dc-subtle uppercase">{t("What's wrong?")}</legend>
            {PUBLIC_REPORT_REASONS.map((value) => (
              <label
                key={value}
                className="flex min-h-11 cursor-pointer items-center gap-2.5 rounded-md border border-border bg-white/[3%] px-3 py-[9px] text-sm text-dc-text transition-colors hover:bg-white/[5%] has-checked:border-input has-checked:bg-white/[7%] has-checked:text-dc-strong has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring"
              >
                <input type="radio" name={group} value={value} checked={reason === value} onChange={() => setReason(value)} className="peer sr-only" />
                <span aria-hidden className="size-5 flex-none rounded-full border-2 border-muted-foreground peer-checked:border-0 peer-checked:bg-[radial-gradient(circle,#fff_0_3.5px,var(--brand)_4.5px)]" />
                {reasons[value]}
              </label>
            ))}
          </fieldset>
          <label className="grid gap-1.5">
            <span className="text-xs font-bold tracking-[0.02em] text-dc-subtle uppercase">{t("Tell us more (optional)")}</span>
            <Textarea value={detail} maxLength={1000} onChange={(event) => setDetail(event.target.value)} className="min-h-20 resize-none rounded-[8px] bg-dc-field dark:bg-dc-field" />
          </label>
          {send.isError ? <p role="alert" className="text-[13px] text-dc-red-text">{errorText(send.error)}</p> : null}
        </div>
        <div className={modalFooter}>
          <DialogClose asChild><Button variant="text-link" disabled={send.isPending}>{t("Cancel")}</Button></DialogClose>
          <Button variant="danger" className="min-w-24" disabled={!reason || send.isPending} onClick={() => send.mutate()}>{t("Send report")}</Button>
        </div>
        <ModalX />
      </DialogContent>
    </Dialog>
  );
}

const wide = "h-11 w-full text-base";
const title = "text-2xl leading-[30px] font-semibold text-pretty wrap-anywhere text-dc-strong";
