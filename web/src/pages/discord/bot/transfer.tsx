import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { ArrowRight, Bot as BotIcon, Clock, Crown, ExternalLink, Info, KeyRound, Link2Off, Lock, MessageSquareText, Package, Pencil, TriangleAlert, Zap } from "lucide-react";
import { createContext, Fragment, useCallback, useContext, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode, type UIEvent } from "react";
import { toast } from "sonner";
import { acceptOnly, confirmMatches, confirmOffTrack, confirmWord, endedReason, endsOn, markOutcomeSeen, outcomeKey, outcomeSeen, outcomeWords, ownerLines, personName, problemWords, recipientLines, refusalWords, transferLink, type ChangeLine, type ProblemFix, type ProblemWords } from "@/lib/transfer";
import { api, ApiError, collaborates, isTransferProblem, type Bot } from "@/api";
import type { BotSharing, BotTransfer, TransferProblem } from "@/api/types";
import { errorText, keys, storeBot, useBots, useBotSecretsAs, useCreditsToday, useMe } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { RadioGroup, fieldLabel } from "@/components/discord/controls";
import { Dots } from "@/components/discord/dots";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tip } from "@/components/ui/tooltip";
import { useI18n } from "@/i18n";
import { faceOf } from "@/lib/rail";
import { cn } from "@/lib/utils";
import { historyKey } from "./history";
import { LinkField } from "./invite-link";
import { useLinkedPlace } from "./linked-place";
import { Face, ModalX } from "./people";
import { small } from "./problems";
import { sharingKey } from "./sharing";

/**
 * Transferring a bot's ownership (src/api/bot-transfers.ts, docs/discord-ui.md): permanent once accepted, so it takes
 * two people and three deliberate steps. Its owner picks one of its editors, sees exactly who in a from → to block,
 * reads what changes (and, in grey, what the editor will need to do before they can accept: never a dead end for the
 * owner) and types the new owner's Discord username (a skimmer picks the wrong person, not the wrong bot); the red
 * Send transfer stays off until it matches. The editor it's for sees a red badge on its rail icon and a notice on its
 * page, reads what they take on, and accepts or declines in their own account. Until then its owner can cancel, and
 * both sides see that it waits wherever the bot shows, with the date it ends. Afterwards its owner is told once how it
 * ended, and the editor's link says why it closed. Never a primary button to start it, never a hover-only one.
 *
 * `TransferHost` holds the two dialogs, one for the page, so Settings' row, the Editors tab's button, the notice above
 * the tabs and a link's `?open=transfer` (camel-builder's `bot_page`) all open the same one.
 */

/** Discord's Developer Portal, where a team is made and people added to it. */
const TEAMS = "https://discord.com/developers/teams";
/** Where the link it gives lives: the app's own address, or (mock mode, on this computer) the public one it stands for. */
const origin = () => (api.mode === "mock" ? "https://bots.camelai.com" : window.location.origin);
/**
 * A filled button that can't be pressed yet (Next, Send transfer, Accept): grey, as every disabled button here
 * (docs/discord-ui.md), but Discord's grey button, so it still reads as a button and not as an empty field.
 */
const offButton = "disabled:bg-secondary disabled:text-dc-faint";

/** Its sharing, as the Editors tab reads it: who edits it, and the transfer waiting (bot.sharing says whether there is one). */
const useSharing = (bot: Bot) =>
  useQuery({ queryKey: sharingKey(bot.id), queryFn: () => api.sharing(bot.id), refetchOnWindowFocus: true, enabled: !!bot.sharing });

type WaitingSummary = NonNullable<NonNullable<Bot["sharing"]>["transfer"]>;
/**
 * After a transfer is sent, canceled, declined or accepted (or refused): what shows it again. `now`: what is waiting
 * since, put in the caches at once (null: nothing), so no button for what's gone shows while they're read again (a
 * second cancel, a declined review reopened).
 */
function useSettle(bot: Bot) {
  const client = useQueryClient();
  return useCallback((now?: WaitingSummary | null) => {
    if (now !== undefined) {
      const patch = (found: Bot) => (found.id === bot.id && found.sharing ? { ...found, sharing: { ...found.sharing, transfer: now } } : found);
      client.setQueryData<Bot>(keys.bot(bot.id), (found) => (found ? patch(found) : found));
      client.setQueryData<Bot[]>(keys.bots, (bots) => bots?.map(patch));
      if (now === null) client.setQueryData<BotSharing>(sharingKey(bot.id), (found) => (found ? { ...found, transfer: null } : found));
    }
    void client.invalidateQueries({ queryKey: sharingKey(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    void client.invalidateQueries({ queryKey: historyKey(bot.id) });
    // An editor's check (their app's team, a name clash) is asked again.
    client.removeQueries({ queryKey: ["transfer-check", bot.id] });
  }, [client, bot.id]);
}

/**
 * Where the focus goes when what had it is gone (a notice put away, a row's buttons after a cancel, the button that
 * opened a dialog): Settings' transfer row, when it shows, else the tab that is open, else `fallback`.
 */
function focusNearby(fallback?: () => void) {
  const row = document.querySelector<HTMLElement>("#transfer [data-row-title]");
  const tab = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
  if (row?.checkVisibility?.() ?? row) row!.focus();
  else if (tab) tab.focus();
  else fallback?.();
}

interface TransferControls {
  /** Open the owner's dialog, or the review for the editor it's for. `from`: what to give the focus back to. */
  open: (from?: HTMLElement | null) => void;
}
const TransferContext = createContext<TransferControls | null>(null);
/** Opens the page's transfer dialogs (TransferHost). */
export const useTransferDialog = () => useContext(TransferContext);

/**
 * The page's transfer dialogs: the owner's, or the review for the editor it's for, chosen as it opens. Should the
 * person's role change while one is open (their accept elsewhere, the editor accepting theirs), it closes: the old
 * owner never finds themself in a review. Closing gives the focus back to what opened it, or (gone with what the dialog
 * did) to what's nearby.
 */
export function TransferHost({ bot, fallback, children }: { bot: Bot; fallback: () => void; children: ReactNode }) {
  const { t } = useI18n();
  // Which dialog, fixed as it opens.
  const [open, setOpen] = useState<"owner" | "review" | null>(null);
  // A new one each opening, so what it shows starts afresh (and stays as it was while it closes).
  const [session, setSession] = useState(0);
  const opener = useRef<HTMLElement | null>(null);
  const sharing = useSharing(bot);
  const me = useMe().data;
  const incoming = bot.sharing?.transfer?.direction === "incoming";
  // Their role, from whichever was read last: its sharing (read again on its own) or the bot.
  const owner = sharing.data ? sharing.data.role === "owner" : !collaborates(bot);
  const last = sharing.data?.lastTransfer;
  // One for them that ended lately: its link says why it closed.
  const endedForMe = !!me && last?.to.id === me.id && last.outcome !== "accepted";
  // Theirs since they accepted it: its link has nothing more to show than the page (no "changed owner recently").
  const justTook = owner && !!me && last?.outcome === "accepted" && last.to.id === me.id;
  const role = owner ? "owner" : "review";
  const controls = useMemo<TransferControls>(() => ({
    open: (from) => {
      opener.current = from ?? null;
      setSession((previous) => previous + 1);
      setOpen(role);
    },
  }), [role]);
  // Their role changed under an open dialog: it closes.
  useEffect(() => {
    if (open && open !== role) setOpen(null);
  }, [open, role]);
  // Its sharing, read again, says otherwise than the bot (accepted, declined or canceled elsewhere): the bot is read
  // again too, so its notice, rail badge and tabs follow.
  const client = useQueryClient();
  const behind = !!sharing.data && !!bot.sharing && (sharing.data.role !== bot.sharing.role || (sharing.data.transfer?.direction ?? null) !== (bot.sharing.transfer?.direction ?? null));
  useEffect(() => {
    if (!behind) return;
    void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
  }, [behind, client, bot.id]);
  // A link's `?open=transfer`: the owner's dialog (a banned bot's link opens nothing: linked-place.tsx), the editor
  // it's for their review (or why it closed), anyone else what there is to see. It waits for the sharing read; one that
  // fails opens the dialog, which says so with Try again.
  useLinkedPlace("transfer", {
    ready: !bot.sharing || !sharing.isPending,
    open: () => {
      if (justTook) return;
      if (owner || incoming || endedForMe) controls.open(null);
      else toast(t("Nothing is waiting for you on {name}.", { name: bot.name }));
    },
  });
  const close = () => setOpen(null);
  const giveBack = (event: Event) => {
    event.preventDefault();
    const from = opener.current;
    opener.current = null;
    if (from?.isConnected) from.focus();
    else focusNearby(fallback);
  };
  const load = { failed: sharing.isError, retrying: sharing.isFetching, retry: () => void sharing.refetch() };
  return (
    <TransferContext.Provider value={controls}>
      {children}
      <OwnerDialog bot={bot} open={open === "owner"} session={session} sharing={sharing.data} load={load} onClose={close} onCloseAutoFocus={giveBack} />
      <ReviewDialog bot={bot} open={open === "review"} session={session} sharing={sharing.data} load={load} onClose={close} onCloseAutoFocus={giveBack} />
    </TransferContext.Provider>
  );
}

/**
 * The part of the screen a phone's keyboard leaves, for a dialog that is the whole screen there: it fits in it, its
 * middle scrolling, so its footer stays above the keyboard.
 */
function useVisibleScreen(open: boolean): CSSProperties | undefined {
  const [box, setBox] = useState<{ top: number; height: number } | null>(null);
  useEffect(() => {
    const view = window.visualViewport;
    if (!open || !view) return;
    const fit = () => setBox({ top: view.offsetTop, height: view.height });
    fit();
    view.addEventListener("resize", fit);
    view.addEventListener("scroll", fit);
    return () => {
      view.removeEventListener("resize", fit);
      view.removeEventListener("scroll", fit);
    };
  }, [open]);
  return box ? ({ "--seen-top": `${box.top}px`, "--seen-height": `${box.height}px` } as CSSProperties) : undefined;
}
/** A phone's whole screen, as far as the keyboard (`useVisibleScreen`). */
const fitsScreen = "max-sm:top-[var(--seen-top,0px)] max-sm:h-[var(--seen-height,100dvh)]";
/** The room a dialog keeps from a computer screen's edges (the app's modal leaves 1rem). */
const EDGE = 16;
/**
 * On a computer, a dialog opens in the middle of the screen, as Discord's do, then keeps its top edge where it opened
 * while its steps change: it only moves up as far as a taller step needs to fit. Set on the element itself, so a new
 * step never draws a frame in the old place. `ready`: what it shows first has loaded (till then it's centred as any).
 * `centre`: a new value centres it again (a result, such as the sent step, rather than a step that grows).
 */
function useSteadyTop(ready: boolean, centre?: string) {
  const [node, setNode] = useState<HTMLElement | null>(null);
  useLayoutEffect(() => {
    if (!node || !ready) return;
    let top: number | null = null;
    const place = () => {
      const room = window.innerHeight;
      const height = node.offsetHeight;
      top = Math.max(EDGE, top === null ? Math.round((room - height) / 2) : Math.min(top, room - EDGE - height));
      node.style.setProperty("--steady-top", `${top}px`);
      node.setAttribute("data-steady", "");
    };
    place();
    const watch = new ResizeObserver(place);
    watch.observe(node);
    // A new window size: the middle again.
    const again = () => {
      top = null;
      place();
    };
    window.addEventListener("resize", again);
    return () => {
      watch.disconnect();
      window.removeEventListener("resize", again);
    };
  }, [node, ready, centre]);
  return setNode;
}
/** Where `useSteadyTop` puts it, on a computer only (a phone's is the whole screen, or a card in the middle). */
const steady = "sm:data-steady:top-(--steady-top) sm:data-steady:translate-y-0";
/**
 * Whether a dialog's middle has scrolled: the bar above it gets its 1px line then, as Discord's do. `step`: a new one
 * starts at its top, without the line.
 */
function useScrolled(step?: string): [boolean, (event: UIEvent<HTMLElement>) => void] {
  const [scrolled, setScrolled] = useState(false);
  useLayoutEffect(() => setScrolled(false), [step]);
  return [scrolled, (event) => setScrolled(event.currentTarget.scrollTop > 0)];
}
/** A dialog's title bar: it stays put while the middle scrolls, with a line under it once that has scrolled. */
const head = (scrolled: boolean) => cn("flex-none border-b px-6 pt-[22px] pb-3 transition-colors max-sm:px-4 max-sm:pt-5", scrolled ? "border-border" : "border-transparent");
/** The middle under such a bar, whose own bottom room makes the title's usual gap. */
const middle = cn(modalBody, "pt-1.5 max-sm:pt-1");
/** Only the title keeps clear of the × (what's under it has the whole width). */
const title = "pr-8 text-xl leading-tight font-semibold text-pretty text-dc-strong outline-none [overflow-wrap:anywhere] max-sm:pr-7";
/** A group's small heading, as Discord's ("WHAT CHANGES"). */
const groupHeading = "text-xs font-semibold tracking-[0.02em] text-muted-foreground uppercase";

/** When a transfer ends, always as a day ("Dec 5"): "7 days" only ever means the wait after an owner change. */
function useEnds() {
  const { locale } = useI18n();
  return (iso: string) => ({ date: endsOn(iso, locale) });
}

/** The cancel, from the Settings row, the Editors tab, the notice and the dialog: it says so, and the bot stays theirs. */
export function useCancelTransfer(bot: Bot, onDone?: () => void) {
  const { t } = useI18n();
  const settle = useSettle(bot);
  return useMutation({
    mutationFn: () => api.cancelTransfer(bot.id),
    onSuccess: () => {
      const person = bot.sharing?.transfer?.person.name;
      toast(person ? t("Transfer to {person} canceled. Their link no longer works. You can send a new one now.", { person }) : t("Transfer canceled. Its link no longer works. You can send a new one now."));
      // Gone at once everywhere it showed (no second Cancel to press), then read again.
      settle(null);
      // Its buttons went with it: the focus goes nearby (Settings' row, or the open tab).
      if (onDone) onDone();
      else window.setTimeout(() => focusNearby());
    },
    onError: (error) => {
      // Already gone (accepted, declined or ended): what there is now shows.
      settle();
      toast.error(error instanceof ApiError && error.status === 404 ? t("That transfer isn't waiting anymore.") : errorText(error));
    },
  });
}

/**
 * The waiting transfer's two buttons, the same everywhere it shows (Settings' row, the Editors tab's row, the notice):
 * Copy link, the small grey button, then Cancel transfer in quiet words (it can be sent again, so it doesn't shout).
 * The words have no padding of their own, so they line up with the edge they end at, or start a line at.
 */
export function TransferActions({ bot, person, onCanceled }: { bot: Bot; person: string; onCanceled?: () => void }) {
  const { t } = useI18n();
  const cancel = useCancelTransfer(bot, onCanceled);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-4 gap-y-2">
      <Button
        variant="grey"
        className={small}
        aria-label={t("Copy the link for {person}", { person })}
        onClick={() => void navigator.clipboard.writeText(transferLink(bot.id, origin())).then(
          () => toast.success(t("Link copied. Send it to {person}.", { person })),
          () => toast.error(t("Couldn't copy: select the link and copy it.")),
        )}
      >
        {t("Copy link")}
      </Button>
      <Button variant="text-link" className={cn(small, "px-0 pointer-coarse:px-0")} aria-label={t("Cancel the transfer to {person}", { person })} disabled={cancel.isPending} onClick={() => cancel.mutate()}>
        {t("Cancel transfer")}
      </Button>
    </span>
  );
}

/** A way out of a problem, as a button (or the Developer Portal's link): what it says, short and long, and what it does. */
interface Fix { label: string; short: string; run?: () => void; href?: string }
/**
 * The owner's own ways out: rename it (Settings' Name), or the Developer Portal's Teams page (to add the editor to its
 * app's team). What only the editor can fix has none: it's theirs, and it never stops the sending. `before`: what to do
 * first (close the dialog).
 */
export function useOwnerFix(bot: Bot, before?: () => void) {
  const { t } = useI18n();
  const navigate = useNavigate();
  return (fix: ProblemFix | undefined): Fix | null => {
    if (fix === "rename") return {
      label: t("Rename {name}", { name: bot.name }), short: t("Rename {name}", { name: bot.name }),
      run: () => {
        before?.();
        void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "settings", open: "name" } });
      },
    };
    if (fix === "portal") return { label: t("Open Teams in the Developer Portal"), short: t("Open Teams"), href: TEAMS };
    return null;
  };
}

/** A way out, as a button or (the Developer Portal) a link that opens a new tab. */
function FixButton({ fix, variant, short = false, className }: { fix: Fix; variant: "blurple" | "grey" | "text-link"; short?: boolean; className?: string }) {
  const { t } = useI18n();
  const words = short ? fix.short : fix.label;
  if (fix.href) return (
    <Button asChild variant={variant} className={className}>
      <a href={fix.href} target="_blank" rel="noreferrer">
        {words} <ExternalLink aria-hidden className="size-3.5" />
        <span className="sr-only">{t("(opens in a new tab)")}</span>
      </a>
    </Button>
  );
  return <Button type="button" variant={variant} className={className} onClick={fix.run}>{words}</Button>;
}
/** A way out after a line of words (a row, the notice, a note): the app's link colour. */
const inlineFix = cn("h-auto min-h-0 p-0 align-baseline text-[13px] font-medium text-dc-link hover:underline pointer-coarse:h-auto pointer-coarse:px-0", "rounded-[4px] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring focus-visible:ring-0");
/** A link-like button inside a sentence (Open Secrets, Add them as an editor first.): its ring 2px out, rounded 4px. */
const inlineLink = "rounded-[4px] font-medium text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
/**
 * The 8px between a sentence's period and its link: a space made wider, which (as any space) goes away where the line
 * breaks, so a link that starts a line starts at its edge.
 */
const gap = <span className="[word-spacing:4px]"> </span>;

/** What the owner's words need about the editor and the bot. */
function namesFor(bot: Bot, editor: Pick<BotTransfer["to"], "name" | "username">, date: string | null) {
  return { name: bot.name, person: personName(editor), handle: editor.username ? `@${editor.username}` : personName(editor), app: bot.app?.name ?? null, command: !bot.app, date };
}
/**
 * What the owner may be told before sending: never a limit (that would tell them the editor's own totals), nor the
 * wait after an owner change (the dialog says that first).
 */
const previewable = (problem: TransferProblem) => !problem.code.startsWith("over_") && problem.code !== "too_soon";
/** What the editor will need to do before they can accept, not a wait that passes by itself (a call, a payment). */
const toFix = (problems: TransferProblem[]) => problems.filter((problem) => !acceptOnly(problem.code) && problem.code !== "too_soon");

/**
 * For its owner, while a transfer waits: what stops the editor accepting now (the first that isn't passing by itself),
 * in words, with the owner's own way out. Read from the sharing query the Editors tab shares.
 */
export function useWaitingProblem(bot: Bot) {
  const sharing = useSharing(bot).data;
  const transfer = sharing?.transfer?.direction === "outgoing" ? sharing.transfer : null;
  const problem = transfer ? toFix(transfer.problems)[0] : undefined;
  if (!transfer || !problem) return null;
  return { problem, words: problemWords(problem, "owner", namesFor(bot, transfer.to, null)) };
}

/**
 * A problem's one look, wherever it shows (the Editors tab's row, Settings' row, the pick list, the confirm step): its
 * words in the soft grey after a 16px mark, an amber triangle for what stops the accept and a grey clock for a wait
 * (a call, a payment), then the owner's own way out, if any. `plain`: no mark, inside a notice that has its own.
 */
function ProblemNote({ text, wait = false, fix = null, plain = false, className }: { text: ReactNode; wait?: boolean; fix?: Fix | null; plain?: boolean; className?: string }) {
  const Icon = wait ? Clock : TriangleAlert;
  return (
    <span className={cn("flex gap-2 text-[13px] leading-[18px] font-normal text-pretty text-dc-subtle", className)}>
      {plain ? null : <Icon aria-hidden className={cn("mt-px size-4 flex-none", wait ? "text-dc-subtle" : "text-warning")} />}
      <span className="min-w-0">
        {text}
        {fix ? <>{gap}<FixButton fix={fix} variant="text-link" short className={inlineFix} /></> : null}
      </span>
    </span>
  );
}

/** "Sam will need to rename their bot named mochi before they can accept, or you can rename mochi (…)." Rename mochi */
export function WaitingProblem({ bot, plain = false, className }: { bot: Bot; plain?: boolean; className?: string }) {
  const waiting = useWaitingProblem(bot);
  const fixFor = useOwnerFix(bot);
  if (!waiting) return null;
  return <ProblemNote text={waiting.words.text} fix={fixFor(waiting.words.fix)} plain={plain} className={className} />;
}

/**
 * Settings' row, just above Pause, download or delete: Transfer (a grey button) once it has editors; with none, how
 * to get one first (for someone moving to a new Discord account too), and Add an editor; while one waits, who for and
 * until when, what stops them now, Copy link and Cancel transfer; in the 7 days after it changed owner, when it can
 * be transferred again.
 */
export function TransferRow({ bot }: { bot: Bot }) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const dialog = useTransferDialog();
  const sharing = useSharing(bot).data;
  const ends = useEnds();
  const waiting = bot.sharing?.transfer?.direction === "outgoing" ? bot.sharing.transfer : null;
  const id = useId();
  if (bot.banned || collaborates(bot)) return null;
  const soon = sharing?.transferAvailableAt && Date.parse(sharing.transferAvailableAt) > Date.now() ? sharing.transferAvailableAt : null;
  const person = waiting ? (waiting.person.name ?? t("Discord user")) : null;
  const hint = waiting && person ? t("Waiting for {person} to accept. The transfer ends {date}.", { person, date: ends(waiting.expiresAt).date })
    : soon ? t("{name} changed owner recently. You can transfer it again on {date}.", { name: bot.name, date: endsOn(soon, locale) })
    : bot.sharing ? t("Make one of {name}'s editors its owner, like your new Discord account. You stay an editor.", { name: bot.name })
    : t("Only an editor can become its owner. Moving to a new Discord account? Add that account as an editor, then transfer {name} to it.", { name: bot.name });
  return (
    <div id="transfer" className="flex scroll-mt-20 flex-col gap-3 border-t px-4 py-3.5 first:border-t-0 sm:flex-row sm:items-center sm:gap-4">
      <div className="grid min-w-0 flex-1 gap-0.5 text-sm">
        <b id={id} data-row-title tabIndex={-1} className="font-semibold text-dc-strong outline-none">{t("Transfer ownership")}</b>
        <span className={cn("text-[13px] text-pretty", waiting ? "text-dc-text" : "text-muted-foreground")}>{hint}</span>
        {waiting ? <WaitingProblem bot={bot} /> : null}
      </div>
      {/* As the row's other buttons: their own width, under the words on a phone (none while it can't be transferred). */}
      {soon && !waiting ? null : (
        <div className="flex flex-none flex-wrap items-center gap-2">
          {waiting && person ? <TransferActions bot={bot} person={person} />
            : bot.sharing ? <Button variant="grey" className={small} aria-describedby={id} onClick={(event) => dialog?.open(event.currentTarget)}>{t("Transfer")}</Button>
            : <Button variant="grey" className={small} onClick={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "editors", open: "add-editor" } })}>{t("Add an editor")}</Button>}
        </div>
      )}
    </div>
  );
}

/**
 * A notice above the tabs, as the app's others: a mark by its first line, its words, and its buttons after them (under
 * them on a phone, from the same edge). `warn`: something needs doing, in the warning colours with a triangle.
 */
function Notice({ icon, iconClass, warn = false, children, actions }: { icon: typeof Crown; iconClass: string; warn?: boolean; children: ReactNode; actions: ReactNode }) {
  const Icon = warn ? TriangleAlert : icon;
  return (
    <div data-slot="transfer-notice" className={cn("flex flex-wrap items-center gap-x-4 gap-y-3 rounded-md border px-4 py-3 text-sm text-foreground", warn ? "border-warning bg-warning/10" : "border-brand/35 bg-brand/12")}>
      {/* Its mark and words keep together, in the middle of a line of buttons beside them. Only the words are said as
          they change (never its buttons). */}
      <div className="flex min-w-[min(100%,240px)] flex-1 items-start gap-3">
        <Icon aria-hidden className={cn("mt-0.5 size-4 flex-none", warn ? "text-warning" : iconClass)} />
        <div role="status" className="grid min-w-0 flex-1 gap-1">{children}</div>
      </div>
      <div className="flex flex-wrap items-center gap-2">{actions}</div>
    </div>
  );
}

/**
 * Above the tabs, on every tab: for the editor it's for, who wants to make them its owner, until when, and Review (its
 * rail icon has the red badge); for its owner, that it waits and until when (a clock), what the editor will need to do
 * first (then in the warning colours), Copy link and Cancel transfer (not on the Editors tab, where the editor's row
 * says it all). With nothing waiting, how its owner's last transfer ended, once.
 */
export function TransferNotice({ bot, editorsOpen = false }: { bot: Bot; editorsOpen?: boolean }) {
  const { t } = useI18n();
  const dialog = useTransferDialog();
  const ends = useEnds();
  const problem = useWaitingProblem(bot);
  const transfer = bot.sharing?.transfer;
  if (bot.banned) return null;
  if (!transfer) return <OutcomeNotice bot={bot} />;
  if (editorsOpen && transfer.direction === "outgoing") return null;
  const person = transfer.person.name ?? t("Discord user");
  const { date } = ends(transfer.expiresAt);
  if (transfer.direction === "incoming") return (
    <Notice icon={Crown} iconClass="text-gold" actions={<Button variant="blurple" className={small} aria-label={t("Review the transfer of {name}", { name: bot.name })} onClick={(event) => dialog?.open(event.currentTarget)}>{t("Review")}</Button>}>
      <p className="text-pretty">{t("{person} wants to make you the owner of {name}. The transfer ends {date}.", { person, name: bot.name, date })}</p>
    </Notice>
  );
  return (
    <Notice icon={Clock} iconClass="text-dc-blurple-text" warn={!!problem} actions={<TransferActions bot={bot} person={person} />}>
      <p className="text-pretty">{t("Waiting for {person} to accept {name} by {date}. It stays yours until they do.", { person, name: bot.name, date })}</p>
      <WaitingProblem bot={bot} plain />
    </Notice>
  );
}

/**
 * How its last transfer ended (in the last 7 days), said once on its page. To its old owner: accepted (and, when it
 * had secrets, that theirs are still in use), declined or ran out (a cancel they did themselves needs nothing). To its
 * new owner: that it's theirs now, and the old owner's secrets to replace, with Open Secrets. OK puts it away for good
 * in this browser.
 */
function OutcomeNotice({ bot }: { bot: Bot }) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const me = useMe().data;
  const last = useSharing(bot).data?.lastTransfer;
  const [closed, setClosed] = useState<string | null>(null);
  const side = !last || !me ? null : last.from.id === me.id ? "owner" : last.to.id === me.id ? "recipient" : null;
  // The new owner's list: the old owner's keys it still uses, by who set them (a list from older servers: all of them).
  const taking = side === "recipient" && last?.outcome === "accepted" && !collaborates(bot);
  const secretsRead = useBotSecretsAs(bot, taking);
  // (A list another part of the page read is in the cache whatever this asks: counted only when it's the new owner's.)
  const known = !taking || !last ? undefined
    : secretsRead.data ? secretsRead.data.secrets.filter((secret) => !secret.setBy || secret.setBy.id === last.from.id).length
    : secretsRead.read.isError ? null : undefined;
  // Said once, as it first shows: after the list has loaded (or failed), never again while it's read anew.
  const [said, setSaid] = useState<{ key: string; words: string | null } | null>(null);
  const key = last ? outcomeKey(bot.id, last) : "";
  const ready = !!last && !!side && (!taking || known !== undefined);
  const fresh = ready ? outcomeWords(last.outcome, side, { name: bot.name, person: personName(side === "owner" ? last.to : last.from), date: endsOn(last.endedAt, locale), secrets: taking ? known ?? null : 0 }) : null;
  useEffect(() => {
    if (ready && said?.key !== key) setSaid({ key, words: fresh });
  }, [ready, said?.key, key, fresh]);
  if (!last || !side || !ready) return null;
  const words = said?.key === key ? said.words : fresh;
  const secrets = taking ? known ?? 1 : 0;
  if (!words || closed === key || outcomeSeen(key)) return null;
  const done = () => {
    markOutcomeSeen(key);
    setClosed(key);
    // The notice goes with its OK: the focus goes nearby.
    window.setTimeout(() => focusNearby());
  };
  const crown = last.outcome === "accepted";
  return (
    <Notice icon={crown ? Crown : last.outcome === "expired" ? Clock : Info} iconClass={crown ? "text-gold" : "text-dc-blurple-text"}
      actions={<>
        {side === "recipient" && secrets > 0 ? (
          <Button variant="grey" className={small} onClick={() => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "settings", open: "secrets" } })}>{t("Open Secrets")}</Button>
        ) : null}
        <Button variant="blurple" className={cn(small, "min-w-14")} aria-label={t("OK, hide this note about {name}", { name: bot.name })} onClick={done}>{t("OK")}</Button>
      </>}>
      <p className="text-pretty">{words}</p>
    </Notice>
  );
}

const ICONS: Record<ChangeLine["icon"], typeof Crown> = {
  owner: Crown, editor: Pencil, ai: Zap, moves: Package, secrets: KeyRound, app: BotIcon, links: Link2Off, madeWith: MessageSquareText, undo: Lock,
};

/**
 * What changes, a line each with its mark, as Discord lists what an app may do, in the one card both sides read ("WHAT
 * CHANGES", "IF YOU ACCEPT"). `onSecrets`: the owner's secrets line ends on Open Secrets.
 */
function ChangeCard({ heading, lines, onSecrets }: { heading: string; lines: ChangeLine[]; onSecrets?: () => void }) {
  const { t } = useI18n();
  const id = useId();
  return (
    <section aria-labelledby={id} className="grid gap-3 rounded-[8px] bg-card px-4 py-3.5">
      <h3 id={id} className={groupHeading}>{heading}</h3>
      <ul aria-labelledby={id} className="grid gap-2.5">
        {lines.map((line) => {
          const Icon = ICONS[line.icon];
          return (
            <li key={line.icon} className="flex gap-3 text-[15px] leading-5 text-dc-text">
              <Icon aria-hidden className={cn("mt-px size-[18px] flex-none", line.icon === "owner" ? "text-gold" : "text-dc-subtle")} />
              <span className="min-w-0 text-pretty [overflow-wrap:anywhere]">
                {line.text}
                {line.action === "secrets" && onSecrets ? <>{gap}<button type="button" onClick={onSecrets} className={inlineLink}>{t("Open Secrets")}</button></> : null}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

/**
 * Someone, as the Editors tab's rows draw them: their picture, their name, and their @username under it. `note`: a
 * grey line under those (what they'll need to do before they can accept).
 */
function PersonLine({ person, note }: { person: BotTransfer["to"]; note?: Pick<ProblemWords, "short" | "wait"> }) {
  const name = personName(person);
  return (
    <span className="flex min-w-0 items-center gap-3">
      <span className="flex-none"><Face id={person.username ?? person.id} name={name} url={person.avatarUrl} /></span>
      <span className="grid min-w-0 text-left">
        <span className="text-base leading-5 font-semibold text-dc-strong [overflow-wrap:anywhere]">{name}</span>
        {person.name && person.username ? <span className="text-sm leading-[18px] font-normal text-muted-foreground [overflow-wrap:anywhere]">@{person.username}</span> : null}
        {note ? <ProblemNote text={note.short} wait={note.wait} className="mt-0.5" /> : null}
      </span>
    </span>
  );
}

/** One line of words, cut with "…" where it doesn't fit, and whole in a tooltip then (never broken mid-word). */
function OneLine({ text, className }: { text: string; className: string }) {
  return <Tip text={text} cut><span className={cn("block truncate", className)}>{text}</span></Tip>;
}

/** One side of the from → to block: picture, name and @username, what they are said to a screen reader. */
function Side({ person, caption }: { person: BotTransfer["to"]; caption: string }) {
  const name = personName(person);
  return (
    <div className="flex min-w-0 items-center gap-2.5">
      <span className="flex-none"><Face id={person.username ?? person.id} name={name} url={person.avatarUrl} size="large" /></span>
      <span className="grid min-w-0">
        <span className="sr-only">{caption}</span>
        <OneLine text={name} className="text-base leading-5 font-semibold text-dc-strong" />
        {person.name && person.username ? <OneLine text={`@${person.username}`} className="text-sm leading-[18px] text-muted-foreground" /> : null}
      </span>
    </div>
  );
}

/**
 * Who gives it to whom, as Discord's Transfer Ownership modal draws it: your picture, an arrow, theirs, on one line,
 * in the middle of the card. Each side as wide as its words, so a long name is cut on its own side and never pushes
 * the other.
 */
function FromTo({ from, to }: { from: BotTransfer["to"]; to: BotTransfer["to"] }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,max-content)_24px_minmax(0,max-content)] items-center justify-center gap-x-4 rounded-[8px] bg-card px-3 py-3">
      <Side person={from} caption={t("Owner now")} />
      <ArrowRight aria-hidden className="size-5 justify-self-center text-dc-subtle" />
      <Side person={to} caption={t("New owner")} />
    </div>
  );
}

type Editor = BotSharing["collaborators"][number];
/** Where the owner's dialog is: no editor to give it to, picking one, reading and confirming, refused, or sent. */
type Step =
  | { kind: "none" } | { kind: "pick" } | { kind: "confirm" } | { kind: "sent" }
  | { kind: "refused"; code: string; words: Pick<ProblemWords, "title" | "text">; fix: Fix | null };
/** The steps that say one thing and close: a card in the middle of a phone's screen, not the whole screen. */
const shortStep = (kind: Step["kind"]) => kind === "none" || kind === "sent" || kind === "refused";

/**
 * The owner's dialog. With one editor it starts on what changes; with more, on picking who (boxed radio rows, as
 * Discord's modals have them, what each would need to do before accepting in grey under them), then Next. Then who
 * exactly (from → to), what the editor will need to do first, what changes (the lines that apply), the warning that
 * it can't be undone once they accept, and their username typed to confirm; the red Send transfer stays off until it
 * matches. A refusal the server gives (it changed owner lately, too many sends, …) shows in place of the form. Sent,
 * it says it waits and gives the link to send them; while one waits, it opens on that. Its title stays "Transfer
 * ownership"; on a computer it opens in the middle and its top stays put from step to step (sent, a result, is in the
 * middle again); on a phone the long steps are the whole screen, above the keyboard, their title bar pinned, and the
 * short ones a card.
 */
/** Whether its sharing read failed, and reading it again (TransferHost's). */
interface Load { failed: boolean; retrying: boolean; retry: () => void }

function OwnerDialog({ bot, open, session, sharing, load, onClose, onCloseAutoFocus }: {
  bot: Bot;
  open: boolean;
  session: number;
  sharing: BotSharing | undefined;
  load: Load;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const screen = useVisibleScreen(open);
  const loading = !!bot.sharing && !sharing;
  // This opening's step and whether it's sending (one from an earlier opening says nothing while this one loads).
  const [shown, setShown] = useState<{ session: number; kind: Step["kind"]; busy: boolean } | null>(null);
  const step = shown?.session === session ? shown.kind : null;
  const busy = shown?.session === session && shown.busy;
  const onStep = useCallback((kind: Step["kind"], sending: boolean) => setShown({ session, kind, busy: sending }), [session]);
  const card = (!!step && shortStep(step)) || (loading && load.failed);
  // A result (sent, refused) is in the middle again; the steps before it keep their top edge.
  const place = useSteadyTop(open && !loading, step === "sent" || step === "refused" ? step : "steps");
  return (
    // While it sends, nothing closes it (Esc, the ×, a press outside), so its answer always shows.
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent
        ref={place}
        showCloseButton={false}
        className={cn(modalContent(!card), !card && fitsScreen, steady, "sm:max-w-[480px]")}
        style={card ? undefined : screen}
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          // The dialog itself, so a keyboard starts at its top and a phone's keyboard doesn't cover what it says.
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {/* Its editors still loading (a press as the page opens): a moment's wait, then the steps from their start. */}
        {loading ? <Loading load={load} /> : <OwnerSteps key={`${session}-${sharing ? "in" : "none"}`} bot={bot} sharing={sharing} onClose={onClose} onStep={onStep} />}
        <ModalX disabled={busy} />
      </DialogContent>
    </Dialog>
  );
}

/** While its sharing loads: the dialog's size, its title for screen readers. Failed: says so, with Try again. */
function Loading({ load }: { load: Load }) {
  const { t } = useI18n();
  if (load.failed) return (
    <>
      <div className={head(false)}>
        <DialogTitle className={title}>{t("Transfer ownership")}</DialogTitle>
      </div>
      <div className={middle}>
        <DialogDescription className="text-base leading-[22px] text-pretty text-dc-text">{t("This didn't load. Check your connection, then try again.")}</DialogDescription>
      </div>
      <div className={modalFooter}>
        <DialogClose asChild><Button type="button" variant="text-link">{t("Close")}</Button></DialogClose>
        {/* While it reads again: the dots, in the button's place. */}
        <Button type="button" variant="blurple" className="relative" disabled={load.retrying} aria-busy={load.retrying || undefined} onClick={load.retry}>
          <span className={cn(load.retrying && "opacity-0")}>{t("Try again")}</span>
          {load.retrying ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
        </Button>
      </div>
    </>
  );
  return (
    <div aria-busy="true" className="grid min-h-40 place-items-center text-muted-foreground">
      <DialogTitle className="sr-only">{t("Transfer ownership")}</DialogTitle>
      <DialogDescription className="sr-only">{t("Loading…")}</DialogDescription>
      <Dots />
    </div>
  );
}

/** `template`'s placeholders in `parts` drawn as given, the rest as words: a sentence translated whole, its parts in place. */
function fill(template: string, parts: Record<string, ReactNode>) {
  return template.split(/(\{[A-Za-z]+\})/).map((part, index) => {
    const key = part.slice(1, -1);
    return part.startsWith("{") && key in parts ? <Fragment key={index}>{parts[key]}</Fragment> : part;
  });
}
/** `template`'s placeholders in `bold` drawn bold ("Type **sam_rolls** to give mochi to **Sam**"). */
const withBold = (template: string, bold: Record<string, string>) =>
  fill(template, Object.fromEntries(Object.entries(bold).map(([key, words]) => [key, <strong className="font-bold text-dc-strong">{words}</strong>])));


function OwnerSteps({ bot, sharing, onClose, onStep }: { bot: Bot; sharing: BotSharing | undefined; onClose: () => void; onStep: (kind: Step["kind"], sending: boolean) => void }) {
  const { t, locale } = useI18n();
  const navigate = useNavigate();
  const settle = useSettle(bot);
  const ends = useEnds();
  const me = useMe().data;
  const fieldId = useId();
  const listId = useId();
  const fixFor = useOwnerFix(bot, onClose);
  const editors = sharing?.collaborators ?? [];
  const waiting = sharing?.transfer?.direction === "outgoing" ? sharing.transfer : null;
  const soon = sharing?.transferAvailableAt && Date.parse(sharing.transferAvailableAt) > Date.now() ? sharing.transferAvailableAt : null;
  const soonDate = soon ? endsOn(soon, locale) : null;
  // Its secrets, for their line in WHAT CHANGES: Send transfer waits for them (the owner's money is the point). Theirs
  // are the ones they set (after transfers a bot keeps keys earlier owners added; an older server's list: all).
  const secretsRead = useBotSecretsAs(bot);
  const secrets = secretsRead.data?.secrets ?? [];
  const mySecrets = secrets.filter((secret) => !secret.setBy || secret.setBy.id === me?.id).length;
  const [step, setStep] = useState<Step>(() => {
    if (waiting) return { kind: "sent" };
    if (soon) return { kind: "refused", code: "too_soon", words: problemWords({ code: "too_soon" }, "owner", namesFor(bot, editors[0] ?? { name: null, username: null }, soonDate)), fix: null };
    if (!editors.length) return { kind: "none" };
    return editors.length === 1 ? { kind: "confirm" } : { kind: "pick" };
  });
  const [scrolled, onScroll] = useScrolled(step.kind);
  const [picked, setPicked] = useState<string | null>(editors.length === 1 ? editors[0]!.id : null);
  const chosen: Editor | undefined = editors.find((editor) => editor.id === picked);
  // Who was picked, kept: an editor who leaves (or is removed) while this is open is still named in what it says.
  const pickedPerson = useRef<Editor | undefined>(chosen);
  if (chosen) pickedPerson.current = chosen;
  const gone = step.kind === "confirm" && !chosen && pickedPerson.current;
  const send = useMutation({
    mutationFn: () => api.sendTransfer(bot.id, chosen!.id, typed.trim().replace(/^@+/, "")),
    onSuccess: (transfer) => {
      setSent(transfer);
      setStep({ kind: "sent" });
      settle({ direction: "outgoing", person: { id: transfer.to.id, name: transfer.to.name }, expiresAt: transfer.expiresAt });
    },
    onError: (error) => {
      // Whatever it was, what there is now is read again (someone left, another tab sent one, it changed owner).
      settle();
      if (!(error instanceof ApiError) || !chosen) return;
      const names = namesFor(bot, chosen, soonDate);
      // A refusal (and, from a server before they only stopped the accept, a problem of the editor's), in place of the form.
      const words = isTransferProblem(error.code) ? problemWords({ code: error.code }, "owner", names) : refusalWords(error.code, names);
      if (!words) return;
      setStep({ kind: "refused", code: error.code, words, fix: "fix" in words ? fixFor(words.fix) : null });
    },
  });
  // The dialog's shape follows the step (a card on a phone for a short one, in the middle again for a result), and
  // nothing closes it while it sends.
  const shape = gone ? "refused" : step.kind;
  useLayoutEffect(() => onStep(shape, send.isPending), [shape, send.isPending, onStep]);
  // A new step takes the place of what had the focus (Next, the red button): its title has it then, so it's read
  // first, and Tab goes on from the top.
  const heading = useRef<HTMLHeadingElement>(null);
  // The step shown last, so only a new one moves the focus (not the first, nor an effect run again).
  const shownStep = useRef(step.kind);
  useEffect(() => {
    if (shownStep.current === step.kind) return;
    shownStep.current = step.kind;
    heading.current?.focus();
  }, [step.kind]);
  const [typed, setTyped] = useState("");
  const [sent, setSent] = useState<BotTransfer | null>(waiting);
  const field = useRef<HTMLInputElement>(null);
  // The username being typed stays in sight as a phone's keyboard comes up and the dialog's middle gets shorter.
  useEffect(() => {
    const input = field.current;
    const scroller = input?.closest<HTMLElement>(".overflow-y-auto");
    if (!input || !scroller) return;
    const keep = new ResizeObserver(() => {
      if (document.activeElement === input) input.scrollIntoView({ block: "nearest" });
    });
    keep.observe(scroller);
    return () => keep.disconnect();
  }, [step.kind]);
  const word = chosen ? confirmWord(chosen, bot.name) : bot.name;
  // The chosen editor's check, once (its app's team, a name clash): nothing extra while it loads, nothing if it fails
  // (the accept checks again anyway).
  const check = useQuery({
    // Its name in the key: a rename asks again (a name clash may be gone).
    queryKey: ["transfer-check", bot.id, chosen?.id ?? "", bot.name],
    queryFn: () => api.transferCheck(bot.id, chosen!.id),
    enabled: step.kind === "confirm" && !!chosen,
    staleTime: 30_000,
    retry: false,
  });
  const closeAnd = (go: () => void) => {
    onClose();
    go();
  };
  const addEditor = () => closeAnd(() => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "editors", open: "add-editor" } }));
  const matches = confirmMatches(typed, word);
  const pickHead = (description?: ReactNode, words = t("Transfer ownership")) => (
    <div className={head(scrolled)}>
      <DialogTitle ref={heading} tabIndex={-1} className={title}>{words}</DialogTitle>
      {description ? <DialogDescription className="mt-1.5 text-sm text-pretty text-muted-foreground">{description}</DialogDescription> : null}
    </div>
  );
  /** The one button that closes a step that only says something: blurple, as a lone button is here. */
  const ok = <DialogClose asChild><Button type="button" variant="blurple" className="min-w-24">{t("OK")}</Button></DialogClose>;

  if (step.kind === "none") {
    return (
      <>
        {pickHead()}
        <div className={middle} onScroll={onScroll}>
          <DialogDescription className="text-base leading-[22px] text-pretty text-dc-text">{t("You can only give {name} to one of its editors. Add the account you want to give it to as an editor first.", { name: bot.name })}</DialogDescription>
          <p className="text-sm text-pretty text-muted-foreground">{t("Moving to a new Discord account? Add that account as an editor, then transfer {name} to it.", { name: bot.name })}</p>
        </div>
        <div className={modalFooter}>
          <DialogClose asChild><Button type="button" variant="text-link">{t("Cancel")}</Button></DialogClose>
          <Button type="button" variant="blurple" onClick={addEditor}>{t("Add an editor")}</Button>
        </div>
      </>
    );
  }

  if (step.kind === "pick") {
    return (
      <>
        {pickHead(<>
          <span id={listId}>{t("Who should be the new owner of {name}? Only its editors can be.", { name: bot.name })}</span>{" "}
          {t("Not listed?")}{" "}
          <button type="button" onClick={addEditor} className={inlineLink}>{t("Add them as an editor first.")}</button>
        </>)}
        <div className={middle} onScroll={onScroll}>
          <RadioGroup
            variant="boxed"
            aria-labelledby={listId}
            value={picked ?? ""}
            onChange={setPicked}
            // The circle on the middle of a row with a picture, as Discord's member pickers.
            className="[&_.dc-radio-pick]:items-center [&_.dc-radio-row]:items-center [&_.dc-radio]:my-0"
            choices={editors.map((editor) => {
              // What they'd need to do before accepting: said here, never a reason they can't be picked.
              const problem = editor.transferProblems.find(previewable);
              return {
                value: editor.id,
                label: <PersonLine person={editor} note={problem ? problemWords(problem, "owner", namesFor(bot, editor, soonDate)) : undefined} />,
              };
            })}
          />
        </div>
        <div className={modalFooter}>
          <DialogClose asChild><Button type="button" variant="text-link">{t("Cancel")}</Button></DialogClose>
          <Button type="button" variant="blurple" className={offButton} disabled={!chosen} onClick={() => setStep({ kind: "confirm" })}>{t("Next")}</Button>
        </div>
      </>
    );
  }

  if (step.kind === "sent" && sent) {
    const person = personName(sent.to);
    const { date } = ends(sent.expiresAt);
    return (
      <>
        <div className={head(scrolled)}>
          <DialogTitle ref={heading} tabIndex={-1} className={title}>{t("Transfer sent")}</DialogTitle>
        </div>
        <div className={middle} onScroll={onScroll}>
          <div className="grid gap-3">
            <DialogDescription className="text-base leading-[22px] text-pretty text-dc-text">
              {t("{name} stays yours until {person} accepts. If they don't, the transfer ends {date}.", { name: bot.name, person, date })}
            </DialogDescription>
            <p className="text-sm text-pretty text-muted-foreground">{t("{person} will see it on camelBots. You can also send them this link. It only opens for them.", { person })}</p>
            <LinkField url={transferLink(bot.id, origin())} label={t("The link for {person}", { person })} copyText={t("Copy")} icon={<Lock aria-hidden className="size-4 flex-none text-dc-subtle" />} />
          </div>
        </div>
        <div className={cn(modalFooter, "sm:justify-between")}>
          <SentCancel bot={bot} onCanceled={onClose} />
          {/* Grey: Copy, in the link's field, is the one main button here. */}
          <DialogClose asChild><Button type="button" variant="grey" className="min-w-24">{t("Done")}</Button></DialogClose>
        </div>
      </>
    );
  }

  // The one they picked isn't an editor any more (they left, or were removed): why, never an empty dialog.
  const refusal = step.kind === "refused" ? step
    : gone ? { kind: "refused" as const, code: "not_editor", words: refusalWords("not_editor", namesFor(bot, pickedPerson.current!, soonDate))!, fix: null }
    : null;
  if (refusal) {
    // Why, as the title, and what to do, as Discord's own refusals say it: no box inside the box.
    return (
      <>
        <div className={head(scrolled)}>
          <DialogTitle ref={heading} tabIndex={-1} className={title}>{refusal.words.title}</DialogTitle>
        </div>
        <div className={middle} onScroll={onScroll}>
          <DialogDescription className="text-base leading-[22px] text-pretty text-dc-text">{refusal.words.text}</DialogDescription>
        </div>
        {/* With a way out, Close in words and the way out as the main button; without, one blurple OK. */}
        <div className={modalFooter}>
          {refusal.fix ? <><DialogClose asChild><Button type="button" variant="text-link">{t("Close")}</Button></DialogClose><FixButton fix={refusal.fix} variant="blurple" /></> : ok}
        </div>
      </>
    );
  }

  // Who exactly, what changes, and their username typed to confirm.
  if (!chosen) return null;
  const person = personName(chosen);
  const owner: BotTransfer["to"] = sharing?.owner ?? { id: me?.id ?? "", name: me?.name ?? null, username: null, avatarUrl: me?.avatarUrl ?? null };
  const others = editors.filter((editor) => editor.id !== chosen.id).map((editor) => personName(editor));
  // The "Made with camelAI" line: hidden now, so it may come back.
  const madeWithHidden = !!sharing?.madeWithHidden;
  const lines = ownerLines(bot, person, { others, secrets: mySecrets, otherSecrets: secrets.length - mySecrets, links: (sharing?.invites ?? []).some((invite) => !invite.ended), madeWithHidden, locale });
  // Its secrets not read yet (or not readable): their line can't be left out unseen, so sending waits. A list already
  // here stays good while a read in the background fails.
  const secretsUnknown = !secretsRead.data;
  // What they'll need to do before they can accept (theirs, a rename, the app's team, a wait): it doesn't stop sending.
  const checked = check.data ?? [];
  const notes = [...chosen.transferProblems, ...checked].filter(previewable)
    .filter((problem, index, all) => all.findIndex((other) => other.code === problem.code) === index).map((problem) => {
    const words = problemWords(problem, "owner", namesFor(bot, chosen, soonDate));
    return { code: problem.code, words, fix: fixFor(words.fix) };
  });
  const expires = ends(new Date(Date.now() + 7 * 86_400_000).toISOString());
  const byName = !chosen.username;
  // Typed wrong, under the field; refused for a reason no step shows (Discord didn't answer the app's team check, the
  // connection, something new), above the buttons: nothing was sent, and Send transfer sends it again.
  const mismatch = confirmOffTrack(typed, word) || (send.error instanceof ApiError && send.error.code === "confirm_mismatch");
  const fieldError = mismatch ? (byName ? t("That doesn't match. Type {word}.", { word }) : t("That's not {person}'s username. Type {word}.", { person, word })) : null;
  const sendError = !mismatch && send.isError
    ? (send.error instanceof ApiError && send.error.code === "discord_unavailable" ? t("Discord didn't answer, so nothing was sent. Try again in a minute.") : errorText(send.error))
    : null;
  return (
    <form
      noValidate
      aria-busy={send.isPending}
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (!matches) return field.current?.focus();
        if (!send.isPending && !secretsUnknown) send.mutate();
      }}
    >
      {pickHead(t("{name} stays yours until {person} accepts.", { name: bot.name, person }))}
      <div className={middle} onScroll={onScroll}>
        {/* Who exactly, by picture and @username: a display name alone could be anyone's. */}
        <FromTo from={owner} to={chosen} />
        {notes.length ? <div className="grid gap-2">{notes.map((note) => <ProblemNote key={note.code} text={note.words.text} wait={note.words.wait} fix={note.fix} />)}</div> : null}
        <ChangeCard heading={t("What changes")} lines={lines} onSecrets={() => closeAnd(() => void navigate({ to: "/bots/$botId", params: { botId: bot.id }, search: { tab: "settings", open: "secrets" } }))} />
        {/* Until its secrets are read, Send transfer waits, and says why. */}
        {secretsUnknown ? (
          <p className="text-[13px] leading-[18px] text-pretty text-dc-subtle" aria-live="polite">
            {secretsRead.read.isError && !secretsRead.read.isFetching ? <>{t("Its secrets didn't load.")}{gap}<button type="button" onClick={() => void secretsRead.read.refetch()} className={cn(inlineLink, "text-[13px]")}>{t("Try again")}</button></> : t("Checking its secrets…")}
          </p>
        ) : null}
        <div className="flex gap-2.5 rounded-[8px] border border-warning bg-warning/10 px-3 py-2.5 text-sm text-dc-text">
          <TriangleAlert aria-hidden className="mt-px size-[18px] flex-none text-warning" />
          <div className="grid gap-1">
            <p className="font-semibold text-pretty text-dc-strong">{t("Once {person} accepts, you can't undo this. Only they could give it back, and not for 7 days.", { person })}</p>
            <p className="text-pretty">{t("They have until {date} to accept. You can cancel until then.", { date: expires.date })}</p>
          </div>
        </div>
        <div className="grid gap-2">
          <label htmlFor={fieldId} className={fieldLabel}>
            {byName ? withBold(t("Type {word} to confirm"), { word }) : withBold(t("Type {word} to give {name} to {person}", { name: bot.name }), { word, person })}
          </label>
          {/* Their username, in the box Add an editor asks for one in (its @ standing for the one pasted with it). */}
          <div className={cn("flex h-10 items-center rounded-[8px] border bg-dc-field", fieldError ? "border-dc-red-text" : "border-input focus-within:border-brand")}>
            {byName ? null : <span aria-hidden className="pl-3 text-base text-dc-faint">@</span>}
            <input
              ref={field}
              id={fieldId}
              value={typed}
              onChange={(event) => {
                setTyped(byName ? event.target.value : event.target.value.replace(/^\s*@+/, ""));
                send.reset();
              }}
              maxLength={64}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="done"
              aria-invalid={fieldError ? true : undefined}
              aria-describedby={fieldError ? `${fieldId}-error` : undefined}
              className={cn("h-full min-w-0 flex-1 bg-transparent pr-3 text-base text-dc-strong outline-none", byName ? "pl-3" : "pl-0.5")}
            />
          </div>
          {fieldError ? <p id={`${fieldId}-error`} role="alert" className="text-[13px] leading-[18px] text-dc-red-text">{fieldError}</p> : null}
        </div>
      </div>
      {/* Just above the buttons, where the press was, whatever has scrolled. */}
      {sendError ? <p role="alert" className="flex-none px-6 pt-2 pb-3 text-sm leading-[18px] text-pretty text-dc-red-text max-sm:px-4">{sendError}</p> : null}
      <div className={modalFooter}>
        {editors.length > 1 ? (
          <Button type="button" variant="text-link" disabled={send.isPending} onClick={() => { setStep({ kind: "pick" }); setTyped(""); send.reset(); }}>{t("Back")}</Button>
        ) : (
          <DialogClose asChild><Button type="button" variant="text-link" disabled={send.isPending}>{t("Cancel")}</Button></DialogClose>
        )}
        <Button type="submit" variant="danger" className={cn("relative", offButton)} disabled={!matches || send.isPending || secretsUnknown} aria-busy={send.isPending || undefined}>
          <span className={cn(send.isPending && "opacity-0")}>{t("Send transfer")}</span>
          {send.isPending ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
        </Button>
      </div>
    </form>
  );
}

/** The sent step's cancel: quiet words, as everywhere the transfer waits. */
function SentCancel({ bot, onCanceled }: { bot: Bot; onCanceled: () => void }) {
  const { t } = useI18n();
  const cancel = useCancelTransfer(bot, onCanceled);
  // Its words start at the body's edge on a computer, as the body's do.
  return <Button type="button" variant="text-link" className="sm:px-0" disabled={cancel.isPending} onClick={() => cancel.mutate()}>{t("Cancel transfer")}</Button>;
}

/**
 * The review, for the editor it's for: Discord's invite card at the top (the bot's picture, who wants to make them its
 * owner, its name, that they can decide later and until when), then what stops it now in one card, each with its way
 * out, then what they take on, and Decline and Accept. Accept is one press, after reading; it stays off while something
 * stops it. Accepted, the page turns into its owner's. It opens with the focus on the dialog itself, so it's read from
 * the top (never on Accept). On a computer it opens in the middle and its top stays put; on a phone it is the whole
 * screen, only the bar with its × staying put, with a line under it once the rest has scrolled. Ended (canceled, ran
 * out), it says why, in a card.
 */
function ReviewDialog({ bot, open, session, sharing, load, onClose, onCloseAutoFocus }: {
  bot: Bot;
  open: boolean;
  session: number;
  sharing: BotSharing | undefined;
  load: Load;
  onClose: () => void;
  onCloseAutoFocus: (event: Event) => void;
}) {
  const screen = useVisibleScreen(open);
  // This opening's shape: ended (a card on a phone, a result in the middle again), and whether it's answering.
  const [shown, setShown] = useState<{ session: number; ended: boolean; busy: boolean } | null>(null);
  const ended = shown?.session === session && shown.ended;
  const busy = shown?.session === session && shown.busy;
  const onShape = useCallback((over: boolean, answering: boolean) => setShown({ session, ended: over, busy: answering }), [session]);
  const card = ended || (!sharing && load.failed);
  const place = useSteadyTop(open && !!sharing, ended ? "ended" : "open");
  return (
    // While an accept or decline is on its way, nothing closes it, so its answer always shows.
    <Dialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <DialogContent
        ref={place}
        showCloseButton={false}
        className={cn(modalContent(!card), !card && fitsScreen, steady, "sm:max-w-[480px]")}
        style={card ? undefined : screen}
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          // On the dialog, not on Accept: it's read first.
          event.preventDefault();
          (event.currentTarget as HTMLElement | null)?.focus();
        }}
        onCloseAutoFocus={onCloseAutoFocus}
      >
        {sharing ? <Review key={session} bot={bot} sharing={sharing} onClose={onClose} onShape={onShape} /> : <><Loading load={load} /><ModalX /></>}
      </DialogContent>
    </Dialog>
  );
}

/** A problem an accept was refused for, from the error's own counts (the read that follows replaces it). */
const problemFrom = (error: ApiError): TransferProblem | null => {
  if (!isTransferProblem(error.code)) return null;
  const { count, limit, adds, scope } = error.extra ?? {};
  return { code: error.code, ...(count === undefined ? {} : { count }), ...(limit === undefined ? {} : { limit }), ...(adds === undefined ? {} : { adds }), ...(scope ? { scope } : {}) };
};

function Review({ bot, sharing, onClose, onShape }: { bot: Bot; sharing: BotSharing; onClose: () => void; onShape: (ended: boolean, busy: boolean) => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const settle = useSettle(bot);
  const ends = useEnds();
  const me = useMe().data;
  const bots = useBots().data ?? [];
  // Their bots' free AI (a day's, or a month's shared with camel-builder), when the page knows it (the usage card's), to set its AI's use beside.
  const today = useCreditsToday(!!me?.credits).data;
  const freeAi = today?.botsPool?.freeCredits ?? null;
  const period = today?.period ?? me?.credits?.freePeriod ?? "day";
  // What it was as the dialog opened: it keeps its words while an accept or decline lands.
  const [transfer, setTransfer] = useState<BotTransfer | null>(sharing.transfer?.direction === "incoming" ? sharing.transfer : null);
  // What an accept was refused for: shown until Check again (a check only the accept makes isn't in the next read).
  const [refusedFor, setRefusedFor] = useState<TransferProblem[]>([]);
  const [ended, setEnded] = useState(!transfer);
  const [scrolled, onScroll] = useScrolled(ended ? "ended" : "open");
  const fresh = sharing.transfer?.direction === "incoming" ? sharing.transfer : null;
  // Read again (the page came back into view, Check again): its problems now.
  useEffect(() => {
    if (fresh) setTransfer(fresh);
  }, [fresh]);
  const over = ended || !transfer;
  const heading = useRef<HTMLHeadingElement>(null);
  // Why it closed, read with its title as the focus lands there.
  const reasonId = useId();
  const problemsHeading = useRef<HTMLHeadingElement>(null);
  const acceptButton = useRef<HTMLButtonElement>(null);
  // Ended while it was open: its title takes the focus, so why is read at once.
  const wasOver = useRef(over);
  useEffect(() => {
    if (over && !wasOver.current) heading.current?.focus();
    wasOver.current = over;
  }, [over]);
  // Check again cleared what stopped it: Accept, which is on now, takes the focus (Check again is gone).
  const shownProblems = transfer ? [...transfer.problems, ...refusedFor.filter((problem) => !transfer.problems.some((found) => found.code === problem.code))] : [];
  const problemCount = shownProblems.length;
  const hadProblems = useRef(problemCount);
  useEffect(() => {
    if (hadProblems.current > 0 && problemCount === 0 && !over) acceptButton.current?.focus();
    hadProblems.current = problemCount;
  }, [problemCount, over]);
  const fail = (error: unknown) => {
    if (error instanceof ApiError && error.code === "transfer_ended") {
      setEnded(true);
      settle(null);
      return;
    }
    // Something stops it now (a call started, a limit): it shows at once, from the refusal's own words and counts,
    // with its way out (Accept goes off), and the read that follows has the rest.
    const problem = error instanceof ApiError ? problemFrom(error) : null;
    if (problem) {
      setRefusedFor((now) => (now.some((found) => found.code === problem.code) ? now : [...now, problem]));
      settle();
      window.setTimeout(() => problemsHeading.current?.focus());
      return;
    }
    settle();
    toast.error(errorText(error));
  };
  const accept = useMutation({
    mutationFn: () => api.acceptTransfer(bot.id, transfer!.id),
    onSuccess: (mine) => {
      storeBot(client, mine);
      settle();
      onClose();
      // No toast: the page, theirs now, says so once above its tabs, with the old owner's secrets to replace.
    },
    onError: (error) => {
      // Discord didn't answer its app's team check: calm, with the same accept again.
      if (error instanceof ApiError && error.code === "discord_unavailable") {
        toast.error(errorText(error), { action: { label: t("Try again"), onClick: () => accept.mutate() } });
        return;
      }
      fail(error);
    },
  });
  const decline = useMutation({
    mutationFn: () => api.declineTransfer(bot.id, transfer!.id),
    onSuccess: () => {
      settle(null);
      onClose();
      toast(t("You declined. {name} stays with {person}.", { name: bot.name, person: personName(transfer!.from) }));
    },
    onError: fail,
  });
  const busy = accept.isPending || decline.isPending;
  useLayoutEffect(() => onShape(over, busy), [over, busy, onShape]);
  // Check again: what the accept was refused for is cleared, and its problems are read anew.
  const recheck = useMutation({
    mutationFn: () => client.refetchQueries({ queryKey: sharingKey(bot.id), exact: true }),
    onSettled: () => setRefusedFor([]),
  });
  // Only the bar with the × stays put; on a computer it's where the × always was.
  const bar = (
    <div className={cn("relative h-12 flex-none border-b transition-colors sm:h-11", scrolled ? "border-border" : "border-transparent")}>
      <ModalX disabled={busy} />
    </div>
  );
  if (over) {
    // Why, from how it ended (for them, lately): canceled, ran out, declined or accepted elsewhere. Who owns it now
    // (never "Sam still owns" to Sam).
    const last = me && sharing.lastTransfer?.to.id === me.id ? sharing.lastTransfer : null;
    const owner = personName(sharing.owner);
    const reason = endedReason(last?.outcome ?? null, { owner: last ? personName(last.from) : owner, date: last ? endsOn(last.endedAt, locale) : "" });
    const owns = me && sharing.owner.id === me.id ? t("You own {name} now.", { name: bot.name }) : t("{owner} still owns {name}.", { owner, name: bot.name });
    return (
      <>
        <div className={head(false)}>
          <DialogTitle ref={heading} tabIndex={-1} aria-describedby={reasonId} className={title}>{t("This transfer isn't open anymore")}</DialogTitle>
        </div>
        <div className={middle}>
          <DialogDescription className="text-base leading-[22px] text-pretty text-dc-text"><span id={reasonId}>{[reason, owns].filter(Boolean).join(" ")}</span></DialogDescription>
        </div>
        <div className={modalFooter}>
          <DialogClose asChild><Button type="button" variant="blurple" className="min-w-24">{t("OK")}</Button></DialogClose>
        </div>
        <ModalX />
      </>
    );
  }
  const owner = personName(transfer.from);
  const others = sharing.collaborators.filter((editor) => editor.id !== me?.id && editor.id !== transfer.to.id).map((editor) => personName(editor));
  const lines = recipientLines(bot, owner, transfer.facts, { others, freeAi, locale, period });
  const handle = transfer.to.username ? `@${transfer.to.username}` : personName(transfer.to);
  const names = { name: bot.name, person: owner, handle, app: transfer.facts.appName ?? bot.app?.name ?? null, command: !bot.app, date: null };
  const { date } = ends(transfer.expiresAt);
  // Their own bot with this name, for Rename your mochi.
  const same = bots.find((other) => other.id !== bot.id && !collaborates(other) && other.name.toLowerCase() === bot.name.toLowerCase());
  return (
    <>
      {bar}
      <div className={cn(modalBody, "pt-0 max-sm:pt-0")} onScroll={onScroll}>
        {/* Discord's invite card: the picture, who it's from, the name, close together; one sentence, the name in it. */}
        <div className="grid justify-items-center pb-1 text-center">
          <BotPicture {...faceOf(bot)} className="mb-4 size-20 text-[80px]" />
          <DialogTitle ref={heading} tabIndex={-1} className="grid gap-1 text-base font-normal text-pretty text-muted-foreground outline-none">
            {fill(t("{person} wants to make you the owner of {name}", { person: owner }), {
              name: <span className="block text-2xl leading-[30px] font-semibold text-dc-strong [overflow-wrap:anywhere]">{bot.name}</span>,
            })}
          </DialogTitle>
          <DialogDescription className="mt-2 text-[13px] text-pretty text-muted-foreground">{t("You can decide later. This transfer ends {date}.", { date })}</DialogDescription>
        </div>
        {/* What stops it now, first: it's why Accept is off. One card, a row each, with its own way out. */}
        {shownProblems.length ? (
          <section aria-labelledby="before-accept" className="grid rounded-[8px] border border-warning/60 bg-warning/10">
            <h3 ref={problemsHeading} tabIndex={-1} id="before-accept" className={cn(groupHeading, "px-4 pt-3.5 pb-1 text-warning outline-none")}>{t("Before you can accept")}</h3>
            <ul className="grid">
              {shownProblems.map((problem) => {
                const words = problemWords(problem, "recipient", names);
                // A wait (a call, a payment) is a grey clock: there's nothing to fix.
                const Icon = words.wait ? Clock : TriangleAlert;
                return (
                  <li key={problem.code} className="flex gap-2.5 border-t border-warning/20 px-4 py-3 text-sm text-dc-text first:border-t-0">
                    <Icon aria-hidden className={cn("mt-px size-[18px] flex-none", words.wait ? "text-dc-subtle" : "text-warning")} />
                    <div className="grid min-w-0 gap-1">
                      <p className="font-semibold text-pretty text-dc-strong [overflow-wrap:anywhere]">{words.title}</p>
                      <p className="text-pretty [overflow-wrap:anywhere]">{words.text}</p>
                      {words.fix === "rename" && same ? (
                        <div className="pt-1">
                          <Button variant="grey" className={small} onClick={() => { onClose(); void navigate({ to: "/bots/$botId", params: { botId: same.id }, search: { tab: "settings", open: "name" } }); }}>
                            {t("Rename your {name}", { name: same.name })}
                          </Button>
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
              })}
            </ul>
            {/* Fixed elsewhere (a rename, a call that ended): one press reads it again. */}
            <div className="flex justify-end border-t border-warning/20 px-4 py-2.5">
              <Button variant="grey" className={small} disabled={recheck.isPending} onClick={() => recheck.mutate()}>{t("Check again")}</Button>
            </div>
          </section>
        ) : null}
        <ChangeCard heading={t("If you accept")} lines={lines} />
      </div>
      <div className={modalFooter}>
        <Button type="button" variant="text-link" className="relative" disabled={busy} onClick={() => decline.mutate()}>
          <span className={cn(decline.isPending && "opacity-0")}>{t("Decline")}</span>
          {decline.isPending ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
        </Button>
        <Button ref={acceptButton} type="button" variant="blurple" className={cn("relative min-w-28", offButton)} disabled={busy || shownProblems.length > 0} onClick={() => accept.mutate()}>
          <span className={cn(accept.isPending && "opacity-0")}>{t("Accept")}</span>
          {accept.isPending ? <span className="absolute inset-0 grid place-items-center"><Dots /></span> : null}
        </Button>
      </div>
    </>
  );
}

/**
 * The Editors tab's tag for the editor a transfer is for, beside their Editor tag, as its owner sees it: amber with a
 * clock, so it can't pass for a role, and words that say it isn't decided.
 */
export function WaitingTag() {
  const { t } = useI18n();
  return (
    <span className="inline-flex h-5 flex-none items-center gap-1 rounded-[4px] bg-warning/15 px-1.5 text-xs font-semibold whitespace-nowrap text-warning">
      <Clock aria-hidden className="size-3" strokeWidth={2.5} />
      {t("Waiting to accept")}
    </span>
  );
}

/** The same row's tag as the editor it's for sees it: theirs to answer, in blurple, as their notice. */
export function OfferedTag() {
  const { t } = useI18n();
  return (
    <span className="inline-flex h-5 flex-none items-center gap-1 rounded-[4px] bg-brand/20 px-1.5 text-xs font-semibold whitespace-nowrap text-dc-blurple-text">
      <Crown aria-hidden className="size-3" strokeWidth={2.5} />
      {t("Offered to you")}
    </span>
  );
}
