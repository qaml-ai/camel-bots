import { useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Check, ChevronDown, FileText, Flag, Link2Off, Shield, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode, type Ref } from "react";
import { toast } from "sonner";
import { api, ApiError } from "@/api";
import { PUBLIC_REPORT_REASONS, type PublicBot, type PublicDashboard, type PublicReportReason, type PublicTextKind } from "@/api/types";
import { errorText, useMe } from "@/api/queries";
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

/** How many commands show before "Show N more" (with one more, they all show: never "Show 1 more"). */
const COMMANDS_SHOWN = 6;
/** The calm card's one button, full width. */
export const gateCta = "mt-6 h-11 w-full";
/** Where a page with no bot to name sends people who want their own. */
export const MAKE_OFF = "/new?ref=public-link-off";

/**
 * A bot's page anyone can open (`/b/<code>`, docs/design/public-add-link.md), as the approved About boards draw it: a
 * strip with the mark, the bot's card (banner in its colour, picture, name, what it does, Add to Discord), what it can
 * do, what it can do in a server, then quiet facts and its links beside them (Terms of Service, Privacy Policy, Report).
 * No sign-in, and nothing about its maker. A bot on its own Discord app (`ownApp`) is added and taken out as any app is,
 * so its words for those differ. A link that stopped working (turned off, replaced, or the team's block) and a page that
 * didn't load are one calm card.
 */
export function PublicBotPage({ code }: { code: string }) {
  const { t } = useI18n();
  const found = useQuery({ queryKey: ["public-bots", code], queryFn: () => api.publicBot(code), retry: false });
  const [reporting, setReporting] = useState(false);
  // Try again puts the loading shape back, and the button goes with it: the focus goes to the heading of whatever
  // comes (the bot, a link that stopped working, or this card again), never to the page.
  const title = useRef<HTMLHeadingElement>(null);
  const retried = useRef(false);
  const settled = found.status !== "pending";
  useEffect(() => {
    if (!settled || !retried.current) return;
    retried.current = false;
    title.current?.focus();
  }, [settled]);
  const name = found.data?.bot.name;
  useEffect(() => {
    if (name) document.title = t("Add {name} to Discord", { name });
  }, [name, t]);

  // The page's own code, loaded or not: the server sends a code that stopped working to /new?ref=public-link-off.
  const make = `/b/${encodeURIComponent(code)}/make`;
  let body: ReactNode;
  if (found.isError) {
    const off = found.error instanceof ApiError && found.error.status === 404;
    body = off ? (
      <Gate titleRef={title} icon={<Link2Off aria-hidden className="size-8" />} title={t("This link doesn't work anymore")} note={t("Ask whoever posted it for a new one.")}>
        <Button asChild variant="blurple" className={gateCta}><a href={MAKE_OFF}>{t("Make your own bot")}</a></Button>
      </Gate>
    ) : (
      <Gate titleRef={title} icon={<TriangleAlert aria-hidden className="size-8" />} title={t("Couldn't load this bot")} note={<span role="alert">{errorText(found.error)}</span>}>
        <Button
          variant="grey"
          className={gateCta}
          onClick={() => {
            retried.current = true;
            void found.refetch();
          }}
        >
          {t("Try again")}
        </Button>
      </Gate>
    );
  } else if (!found.data) {
    body = <Loading />;
  } else {
    body = <About data={found.data} titleRef={title} onReport={() => setReporting(true)} />;
  }
  return (
    <div className="ab-page">
      <header className="ab-top">
        <a className="ab-mark ab-focus" href={make}>camelAI</a>
      </header>
      {/* Not a live region: it would read the whole page out when the bot comes. An error says itself (`role="alert"`). */}
      <div className="flex flex-[1_0_auto] flex-col">{body}</div>
      <footer className="ab-foot">
        <p className="ab-made">{t("Made with camelAI.")} <a className="ab-link ab-focus" href={make}>{t("Build your own bot.")}</a></p>
      </footer>
      {found.data ? <ReportDialog code={code} name={found.data.bot.name} open={reporting} onClose={() => setReporting(false)} /> : null}
    </div>
  );
}

/**
 * One calm card a little above the middle: the link that stopped working, or the page that didn't load: `icon`, the
 * heading `title` and its `note`. With `bot` it is the bot's own card, in About-Private's shape: its colour on the
 * banner, its picture, its name with the APP tag as the heading, then `title` as one line with its small `icon`, then
 * the `note` (if any).
 */
export function Gate({ titleRef, icon, bot, title, note, children }: { titleRef: Ref<HTMLHeadingElement>; icon?: ReactNode; bot?: PublicBot["bot"]; title: ReactNode; note?: ReactNode; children: ReactNode }) {
  const { t } = useI18n();
  const tint = bot ? tintOf(bot) : null;
  return (
    <main className="ab-gate-wrap">
      <section className="ab-card ab-gate" style={tint ? ({ "--ab-tint": tint } as CSSProperties) : undefined}>
        <div aria-hidden className="ab-gate-banner" />
        {bot ? (
          <>
            <span aria-hidden className="ab-gate-pic ab-gate-bot">
              <BotPicture picture={bot.picture} emoji={bot.avatarEmoji ?? "🤖"} color={tint ?? "var(--brand)"} className="size-full text-[1.2em]" />
            </span>
            {/* The tag is only a look: the heading is the name. */}
            <h1 ref={titleRef} tabIndex={-1} className="ab-gate-name">{bot.name}<span aria-hidden className="ab-app-tag">{t("APP")}</span></h1>
            <p className="ab-gate-status">{icon}{title}</p>
          </>
        ) : (
          <>
            <span aria-hidden className="ab-gate-pic">{icon}</span>
            <h1 ref={titleRef} tabIndex={-1} className="ab-gate-title">{title}</h1>
          </>
        )}
        {note ? <p className="ab-gate-note">{note}</p> : null}
        {children}
      </section>
    </main>
  );
}

/** The card's shape while the bot loads, so nothing jumps when it comes. */
function Loading() {
  const { t } = useI18n();
  return (
    <main className="ab" aria-busy="true">
      <div className="ab-col">
        <span className="sr-only">{t("Loading…")}</span>
        <section aria-hidden className="ab-card">
          <div className="ab-banner" style={{ backgroundColor: "var(--dc-tile)", backgroundImage: "none" }} />
          <div className="ab-hero-body">
            <span className="ab-pic bg-secondary" />
            <span className="ab-name"><span className="ab-skel block h-7 w-40" /></span>
            {/* Add to Discord's box: the name row is its height already. */}
            <span className="ab-cta ab-skel ab-cta-skel" />
            <span className="ab-desc grid gap-2 pt-2"><span className="ab-skel block h-4 w-full max-w-[560px]" /><span className="ab-skel block h-4 w-2/3 max-w-[380px]" /></span>
          </div>
        </section>
      </div>
    </main>
  );
}

/**
 * A bot's own colour, when it's one: the banner and its pictures take it. Anything else is the brand's, as is a bot
 * with an uploaded picture (its emoji's colour is one nobody sees there).
 */
export const tintOf = (bot: PublicBot["bot"]) => {
  if (bot.picture) return null;
  const color = pictureColor(bot.avatarEmoji ?? "🤖", bot.avatarColor);
  return color && /^#[0-9a-f]{6}$/i.test(color) ? color : null;
};

/** How many line breaks its maker's About keeps: any after these are spaces, so it can't push the page down. */
const ABOUT_BREAKS = 6;
/**
 * A line nobody can see: white space, format characters (zero-width ones), lone marks, and the Hangul and Braille blanks
 * (U+3164, U+115F, U+1160, U+FFA0, U+2800). It counts as empty.
 */
const BLANK_LINE = /^[\s\p{Cf}\p{M}\u3164\u115f\u1160\uffa0\u2800]*$/u;

/**
 * Its maker's About: every kind of line break made one, lines nobody can see emptied, never more than one empty line in
 * a row, trimmed, and at most `ABOUT_BREAKS` breaks.
 */
function aboutOf(about: string | null) {
  if (!about) return null;
  const lines = about.replace(/\r\n?|[\u2028\u2029\u0085\v\f]/g, "\n").split("\n").map((line) => (BLANK_LINE.test(line) ? "" : line));
  let breaks = 0;
  const text = lines.join("\n").replace(/\n{3,}/g, "\n\n").trim().replace(/\n/g, () => (++breaks > ABOUT_BREAKS ? " " : "\n"));
  return text || null;
}

/** Whether someone has a page to open: they own the bot, or the list has a server where they can open one. */
export const hasPagesToOpen = (shared: PublicDashboard | undefined) => !!shared && (shared.owner || shared.servers.length > 0);

function About({ data, titleRef, onReport }: { data: PublicBot; titleRef: Ref<HTMLHeadingElement>; onReport: () => void }) {
  const { t } = useI18n();
  const { bot } = data;
  // The dashboard line shows only to a signed-in person with a page to open: they own the bot, or the server's list
  // has a server where they can open one (members of servers that added it through the link included, on a bot with
  // per-server storage and a member page). It reads the dashboard page's own query, so pressing it opens at once.
  // Signed out, loading or any error: no line and nothing said here. No read is made without a session (useMe is
  // null then, with no redirect).
  const me = useMe();
  const viewer = me.data?.id;
  const shared = useQuery({
    queryKey: ["public-bots", data.code, "dashboard", viewer],
    queryFn: () => api.publicDashboard(data.code),
    retry: false, refetchOnWindowFocus: false, enabled: data.dashboard && !!viewer,
  });
  const offerDashboard = data.dashboard && !!viewer && hasPagesToOpen(shared.data);
  // What it asks for beyond reading and sending in its channels, by capability (src/discord/public-consent.ts).
  const words: Record<string, string> = {
    moderation: t("Ban, kick and time out members"), roles: t("Give and take roles"), channels: t("Make channels and threads"),
    messages: t("Delete messages and DM people who use the bot"), manageChannels: t("Change and delete channels"), manageRoles: t("Change and delete roles"),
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
  // Camel's app asks which channels; its own app goes into every channel it can see, as Discord apps do.
  const readsAndSends = data.ownApp ? t("Read and send messages in every channel it can see") : t("Read and send messages in the channels you pick");
  const about = aboutOf(bot.about);
  const [all, setAll] = useState(false);
  const shown = all || bot.commands.length <= COMMANDS_SHOWN + 1 ? bot.commands : bot.commands.slice(0, COMMANDS_SHOWN);
  const more = bot.commands.length - shown.length;
  // Show more takes itself away: the focus goes to the first command it brought.
  const firstNew = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (all) firstNew.current?.focus();
  }, [all]);
  const tint = tintOf(bot);
  // The emoji is 60% of the circle, as on the boards (BotPicture's own is half). No colour of its own: the brand's.
  const picture = (className: string) => (
    <span aria-hidden className={className}>
      <BotPicture picture={bot.picture} emoji={bot.avatarEmoji ?? "🤖"} color={tint ?? "var(--brand)"} className="size-full text-[1.2em]" />
    </span>
  );
  return (
    <main className="ab" style={tint ? ({ "--ab-tint": tint } as CSSProperties) : undefined}>
      <div className="ab-col">
        <section className="ab-card" aria-labelledby="ab-name">
          <div aria-hidden className="ab-banner" />
          <div className="ab-hero-body">
            {picture("ab-pic")}
            <div className="ab-name">
              <h1 id="ab-name" ref={titleRef} tabIndex={-1}>{bot.name}</h1>
              <span className="ab-app-tag">{t("APP")}</span>
            </div>
            <Button asChild variant="blurple" size="lg" className="ab-cta px-5">
              <a href={data.addUrl}>{t("Add to Discord")}</a>
            </Button>
            {/* Its maker's words, or ours in the quiet style: the two never look alike. */}
            {about ? <p className="ab-desc">{about}</p> : <p className="ab-desc ab-desc-none">{t("A Discord bot made with camelBots.")}</p>}
            {/* On Camel's app, Discord's screen names camelBot and asks for a channel; its own app is a Discord app like any other. */}
            {/* It starts with who it's for: whoever adds it. */}
            <p className="ab-quiet">
              {data.ownApp
                ? t("To add {name}, you need the Manage Server permission. Discord will show {name}'s own name. It works in every channel it can see.", { name: bot.name })
                : t("To add {name}, you need the Manage Server permission. Discord will show the name camelBot. That's normal, {name} runs on it. Then you pick a channel.", { name: bot.name })}
            </p>
            {/*
              People already in a server with it open its dashboard: a quiet line apart from the note on adding it, and on a
              phone the question over a grey button (About-Phone), so a member knows which button is theirs. One shows at a time.
            */}
            {offerDashboard ? (
              <>
                <p className="ab-quiet ab-dash-line">{withLink(t("In a server with {name}? {link}.", KEEP), bot.name, <Link to="/b/$code/dashboard" params={{ code: data.code }} className="ab-link ab-focus">{t("Open your dashboard")}</Link>)}</p>
                <div className="ab-dash-btn">
                  <p className="ab-dash-ask">{t("In a server with {name}?", { name: bot.name })}</p>
                  <Button asChild variant="grey" size="lg" className="w-full">
                    <Link to="/b/$code/dashboard" params={{ code: data.code }}>{t("Open your dashboard")}</Link>
                  </Button>
                </div>
              </>
            ) : null}
          </div>
        </section>

        <div className="ab-grid">
          <div className="ab-main">
            {bot.commands.length ? (
              <section>
                <h2 className="ab-caps ab-h">{t("What it can do")}</h2>
                <div className="ab-card grid grid-cols-[minmax(0,1fr)]">
                  <div className="ab-cmds-head">{picture("ab-cmds-pic")}<span className="ab-caps">{bot.name}</span></div>
                  <ul className="ab-cmds-list">
                    {shown.map((command, index) => (
                      <li key={command.name} className="ab-cmd" ref={index === COMMANDS_SHOWN ? firstNew : undefined} tabIndex={all && index === COMMANDS_SHOWN ? -1 : undefined}>
                        <span className="ab-cmd-name">{command.name}</span>
                        {command.description ? <span className="ab-cmd-desc">{command.description}</span> : null}
                      </li>
                    ))}
                  </ul>
                  {more > 0 ? (
                    <button type="button" onClick={() => setAll(true)} className="ab-more ab-link ab-focus">
                      {t("Show {count} more", { count: String(more) })}
                    </button>
                  ) : null}
                </div>
              </section>
            ) : null}

            <section>
              <h2 className="ab-caps ab-h">{t("What it can do in a server")}</h2>
              {asked.length ? (
                // Open from the start: what it asks for is there to read before Add, with no click. People can fold it.
                <details className="ab-card ab-fold" open>
                  <summary>
                    <span className="ab-when-closed">
                      {asked.length === 1 ? t("Reads and sends messages, and 1 more.") : t("Reads and sends messages, and {count} more.", { count: String(asked.length) })}
                    </span>
                    <span className="ab-when-open">{t("{count} permissions", { count: String(asked.length + 1) })}</span>
                    <ChevronDown aria-hidden className="size-4" />
                  </summary>
                  <ul>
                    <li className="ab-need"><Check aria-hidden className="size-4" />{readsAndSends}</li>
                    {asked.map((line) => <li key={line} className="ab-need"><Check aria-hidden className="size-4" />{line}</li>)}
                  </ul>
                </details>
              ) : (
                // Nothing beyond reading and sending: one line, nothing to open.
                <p className="ab-card ab-fold-flat">{readsAndSends}</p>
              )}
            </section>
          </div>

          <aside className="ab-side">
            <section>
              <h2 className="ab-caps ab-h">{t("In your server")}</h2>
              <div className="ab-facts">
                <p>
                  {data.ownApp
                    ? t("It's free for your server. To take it out, remove it in Server Settings, under Integrations, like any other app.")
                    : withCommand(t("It's free for your server. To take it out, use {command} in its channel."))}
                </p>
                <p>{t("The person who made {name} can see the messages it reads there.", { name: bot.name })}</p>
              </div>
            </section>
            <section>
              <h2 className="ab-caps ab-h">{t("Links")}</h2>
              <ul className="ab-links">
                <li>
                  <Link to="/b/$code/terms" params={{ code: data.code }} className="ab-focus"><FileText aria-hidden />{t("Terms of Service")}</Link>
                </li>
                <li>
                  <Link to="/b/$code/privacy" params={{ code: data.code }} className="ab-focus"><Shield aria-hidden />{t("Privacy Policy")}</Link>
                </li>
                <li>
                  <button type="button" onClick={onReport} className="ab-focus"><Flag aria-hidden />{t("Report this bot")}</button>
                </li>
              </ul>
            </section>
          </aside>
        </div>
      </div>
    </main>
  );
}

/**
 * A sentence with `{command}` in it: /camel remove there in Discord's command pill (create/discord-bits.tsx's `Pill`,
 * drawn here so this page doesn't load the create flow), never broken across lines.
 */
function withCommand(sentence: string) {
  const [before, after] = sentence.split("{command}");
  return (
    <>
      {before}
      <span className="rounded-[3px] bg-dc-mention px-[3px] font-medium whitespace-nowrap text-dc-mention-text">/camel remove</span>
      {after}
    </>
  );
}

/** The sentence's own `{name}` and `{link}`, kept as they are by t(), for withLink. */
const KEEP = { name: "{name}", link: "{link}" };
/**
 * A sentence with `{name}` and `{link}` in it: the link where `{link}` is. It is split before the name goes in, so a
 * name with "{link}" in it is only words.
 */
function withLink(sentence: string, name: string, link: ReactNode) {
  const [before = "", after = ""] = sentence.split("{link}");
  const named = (part: string) => part.replace(/\{name\}/g, () => name);
  return (
    <>
      {named(before)}
      {link}
      {named(after)}
    </>
  );
}

/**
 * Report: one reason, a few words if they like. Nothing about who sent it is kept. `page`: the page it was sent from,
 * when it isn't the About page (an owner's Terms or Privacy Policy, so the team reads the right text).
 */
export function ReportDialog({ code, name, page, open, onClose }: { code: string; name: string; page?: PublicTextKind; open: boolean; onClose: () => void }) {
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
    mutationFn: () => api.reportPublicBot(code, { reason: reason!, ...(detail.trim() ? { detail: detail.trim() } : {}), ...(page ? { page } : {}) }),
    onSuccess: () => {
      close();
      toast.success(t("Thanks. The camelBots team will look at it."));
    },
  });
  return (
    <Dialog open={open} onOpenChange={(next) => !next && !send.isPending && close()}>
      <DialogContent showCloseButton={false} className={cn(modalContent(true), "sm:max-w-[440px]")}>
        <div className={modalHead}>
          {/* A 32-letter name with no break in it wraps rather than running past the window. */}
          <DialogTitle className="text-xl leading-tight font-semibold wrap-anywhere text-dc-strong">{t("Report {name}", { name })}</DialogTitle>
          <DialogDescription className="mt-1.5 text-sm text-pretty wrap-anywhere text-muted-foreground">{t("Reports go to the camelBots team, not {name}'s maker.", { name })}</DialogDescription>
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
