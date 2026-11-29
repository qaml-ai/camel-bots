import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Lock, Plus, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { toast } from "sonner";
import { editorHostsWarning } from "@/lib/secrets";
import { api, type Bot } from "@/api";
import type { BotActivity, BotInvite, BotSecret, BotSharing } from "@/api/types";
import { errorText, keys, useBotSecrets, useMe } from "@/api/queries";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { ago } from "@/lib/time";
import { cn } from "@/lib/utils";
import { useLinkedDialog } from "./linked-place";
import { HistoryRow } from "./history";
import { Disclosure, LinkField } from "./invite-link";
import { Face, ModalX } from "./people";
import { small } from "./problems";
import { OfferedTag, TransferActions, useTransferDialog, WaitingProblem, WaitingTag } from "./transfer";
import { endsOn } from "@/lib/transfer";
import { T, useI18n } from "@/i18n";

type Person = Pick<BotSharing["collaborators"][number], "id" | "name" | "username">;
type Editor = BotSharing["collaborators"][number];
type Link = BotSharing["invites"][number];
type Confirm = { kind: "remove"; person: Editor } | { kind: "all" } | { kind: "leave" };
type Translate = ReturnType<typeof useI18n>["t"];
/** What the add dialog shows: step 1 (nothing made yet), or step 2 with a link a row's New link made. */
type Adding = { made?: BotInvite; replaced?: boolean };

/** A Discord username as the server takes it (src/api/sharing.ts): lowercase letters, digits, _ and ., 2 to 32. */
const USERNAME = /^(?!.*\.\.)[a-z0-9_.]{2,32}$/;
/** What no Discord username can have, whatever comes next: said at once, before Create link is pressed. */
const neverAUsername = (name: string) => /[^a-z0-9_.]/.test(name) || name.includes("..") || name.length > 32;
/** A display name rather than a username: spaces or emoji ("Leo Builds", "leo 🎲"). */
const displayName = (typed: string) => /\s/.test(typed.trim()) || /\p{Extended_Pictographic}/u.test(typed);

/** Their display name, else their @username, else "Discord user": never a raw id. */
const nameOf = (person: Person, t: Translate) => person.name ?? (person.username ? `@${person.username}` : t("Discord user"));

/** The sharing query, which the bot page also reads for the Editors tab's count. Fresh when the tab comes back. */
export const sharingKey = (bot: string) => ["bots", bot, "sharing"] as const;

/**
 * The Editors tab (src/api/sharing.ts): the one list of who can change the bot, in Discord's member-list groups (the
 * owner, its editors, the links not used yet). Its owner adds an editor by Discord username (a link that works once,
 * for them alone), makes a new link, cancels or clears one, removes one editor or all of them; an editor sees whose bot
 * it is and who else edits it, and can leave. Never "share" or "invite" here: those words mean letting people use the
 * bot (the Share tab's "Let people use {name}", `onUse`). `onSecrets`: Settings' Secrets row, from the add dialog.
 */
export function EditorsSection({ bot, onUse, onSecrets }: { bot: Bot; onUse: () => void; onSecrets: () => void }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const me = useMe().data;
  const sharing = useQuery({ queryKey: sharingKey(bot.id), queryFn: () => api.sharing(bot.id), refetchOnWindowFocus: true });
  const owner = sharing.data?.role === "owner";
  const secrets = useBotSecrets(bot.id, owner);
  const [dialog, setDialog] = useState<Adding | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  // Add an editor is rendered in one place, so it survives the list's changes and the focus can always go back to it.
  const addButton = useRef<HTMLButtonElement>(null);
  const dialogFocus = useLinkedDialog("add-editor", addButton, owner && !bot.banned, () => setDialog({}));
  const removed = useRef(false);
  const transferDialog = useTransferDialog();
  const settle = (next?: BotSharing) => {
    if (next) client.setQueryData(sharingKey(bot.id), next);
    else void client.invalidateQueries({ queryKey: sharingKey(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bot(bot.id) });
    void client.invalidateQueries({ queryKey: keys.bots, exact: true });
    void client.invalidateQueries({ queryKey: ["bots", bot.id, "activity"] });
  };
  // Cancel link (a waiting link: says so) or Clear (an ended one: its row just goes).
  const cancel = useMutation({
    mutationFn: (link: Link) => api.cancelInvite(bot.id, link.id),
    onSuccess: (next, link) => {
      // Its row is gone once this returns, so the focus has somewhere to be.
      flushSync(() => settle(next));
      addButton.current?.focus();
      if (!link.ended) toast(t("Link for @{username} canceled", { username: link.username }));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  // The server cancels their old link as it makes the new one.
  const renew = useMutation({
    mutationFn: (link: Link) => api.invite(bot.id, link.username),
    onSuccess: (made, link) => {
      settle();
      setDialog({ made, replaced: !link.ended });
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const remove = useMutation({
    mutationFn: (person: Person) => api.removeCollaborator(bot.id, person.id),
    onSuccess: (_done, person) => {
      if (person.id === me?.id) {
        toast(t("You left {name}", { name: bot.name }));
        void client.invalidateQueries({ queryKey: keys.bots, exact: true });
        void navigate({ to: "/" });
        return;
      }
      removed.current = true;
      setConfirm(null);
      settle();
      toast(t("{name} removed", { name: nameOf(person, t) }));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  const removeAll = useMutation({
    mutationFn: () => api.setShared(bot.id, false),
    onSuccess: (next) => {
      removed.current = true;
      setConfirm(null);
      settle(next);
      toast(t("Editors removed"));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  // The dialog keeps its words while it closes.
  const lastConfirm = useRef<Confirm | null>(null);
  if (confirm) lastConfirm.current = confirm;
  const asked = confirm ?? lastConfirm.current;
  if (!sharing.data) return null;
  const view = sharing.data;
  const ownerName = nameOf(view.owner, t);
  const busy = remove.isPending || removeAll.isPending;
  const handle = (person: Person) => (person.username && person.name ? `@${person.username}` : null);
  // By username, so a row stays put when it gets a new link.
  const links = owner ? [...view.invites].sort((a, b) => a.username.localeCompare(b.username)) : [];
  const people = view.collaborators.length + links.length > 0;
  // A transfer of its ownership, waiting: on the row of the editor it's for, for its owner and for them.
  const transfer = view.transfer;
  // In the 7 days after it changed owner it can't be transferred (Settings' row says until when).
  const soon = !!view.transferAvailableAt && Date.parse(view.transferAvailableAt) > Date.now();
  // Secrets leave with the editor who set them (src/app/bot-secrets.ts): said before removing or leaving.
  const goWith = (count: number) => count === 1 ? t("Their secret goes with them, so {name} stops using that key. Add your own first if {name} needs it.", { name: bot.name })
    : count > 1 ? t("Their {count} secrets go with them, so {name} stops using those keys. Add your own first if {name} needs them.", { count, name: bot.name })
    : null;
  const mineGo = (count: number) => count === 1 ? t("Your secret on {name} is removed too.", { name: bot.name })
    : count > 1 ? t("Your {count} secrets on {name} are removed too.", { count, name: bot.name })
    : null;
  // The person looking, so they find themself in the list.
  const you = <span className="font-normal text-muted-foreground">{t("(you)")}</span>;
  const lists = (
    <div className="grid gap-5">
      <Group title={t("Owner")}>
        <PersonRow
          face={<Face id={view.owner.username ?? view.owner.id} name={ownerName} url={view.owner.avatarUrl} />} name={ownerName} after={owner ? you : null} role="owner" tag={t("Owner")} note={handle(view.owner)}
          // Its owner's way to hand it over, on their own row: the same small button as an editor's Remove, never a
          // primary one (docs/discord-ui.md).
          actions={owner && view.collaborators.length && !transfer && !soon && !bot.banned && transferDialog ? (
            <Button variant="grey" className={small} onClick={(event) => transferDialog.open(event.currentTarget)}>
              {t("Transfer ownership")}
            </Button>
          ) : null}
        />
      </Group>
      {view.collaborators.length ? (
        <Group title={t("Editors — {count}", { count: view.collaborators.length })}>
          {view.collaborators.map((person) => {
            const becoming = transfer?.to.id === person.id;
            const name = nameOf(person, t);
            const yours = person.id === me?.id;
            return (
              <PersonRow
                key={person.id}
                face={<Face id={person.username ?? person.id} name={name} url={person.avatarUrl} />}
                name={name}
                after={yours ? you : null}
                role="editor"
                tag={t("Editor")}
                // Its owner sees it waits; the editor it's for, that it's theirs to answer.
                more={becoming ? (yours ? <OfferedTag /> : <WaitingTag />) : null}
                note={becoming && owner
                  ? [handle(person), t("transfer ends {date}", { date: endsOn(transfer.expiresAt, locale) })].filter(Boolean).join(" · ")
                  : [handle(person), t("joined {time}", { time: ago(Date.parse(person.joinedAt), Date.now(), locale) })].filter(Boolean).join(" · ")}
                // What stops them accepting now, theirs or the bot's to fix, with its way out.
                alert={becoming && owner ? <WaitingProblem bot={bot} /> : null}
                actions={owner && becoming ? <TransferActions bot={bot} person={name} onCanceled={() => addButton.current?.focus()} />
                : becoming && yours && transferDialog ? (
                  <Button variant="grey" className={small} aria-label={t("Review the transfer of {name}", { name: bot.name })} onClick={(event) => transferDialog.open(event.currentTarget)}>{t("Review")}</Button>
                ) : owner ? (
                  // Red words, unlike New link's: it takes access away.
                  <Button variant="grey" className={cn(small, "text-dc-red-soft hover:bg-destructive hover:text-white")} aria-label={t("Remove {name}", { name })} onClick={() => setConfirm({ kind: "remove", person })}>
                    {t("Remove")}
                  </Button>
                ) : null}
              />
            );
          })}
        </Group>
      ) : null}
      {links.length ? (
        <Group title={t("Links — {count}", { count: links.length })}>
          {links.map((link) => (
            <PersonRow
              key={link.username}
              face={<Face id={link.username} name={link.username} muted />}
              muted
              name={`@${link.username}`}
              role={link.ended ? "ended" : "waiting"}
              tag={link.ended ? t("Link ended") : t("Waiting")}
              note={link.ended
                ? t("Ended {date}", { date: new Intl.DateTimeFormat(locale, { month: "short", day: "numeric" }).format(Date.parse(link.expiresAt)) })
                : t("Link ends {time}", { time: ago(Date.parse(link.expiresAt), Date.now(), locale) })}
              actions={(
                <>
                  {/* A banned bot gets no new editor links. */}
                  {bot.banned ? null : (
                    <Button variant="grey" className={small} aria-label={t("New link for @{username}", { username: link.username })} disabled={renew.isPending} onClick={() => renew.mutate(link)}>
                      {t("New link")}
                    </Button>
                  )}
                  <Button
                    variant="text-link"
                    // The quiet one first (as a modal's Cancel), so every grey button ends on the row's right edge; on a
                    // phone, under the line, New link leads.
                    className={cn(small, "px-2 text-muted-foreground hover:text-dc-strong sm:-order-1")}
                    aria-label={link.ended ? t("Clear the link for @{username}", { username: link.username }) : t("Cancel the link for @{username}", { username: link.username })}
                    disabled={cancel.isPending && cancel.variables?.id === link.id}
                    onClick={() => cancel.mutate(link)}
                  >
                    {link.ended ? t("Clear") : t("Cancel link")}
                  </Button>
                </>
              )}
            />
          ))}
        </Group>
      ) : null}
    </div>
  );
  return (
    <>
      <div className="grid gap-4 px-4 py-4">
        {!owner ? (
          <div className="grid gap-4">
            <div className="grid gap-1">
              <p className="text-sm text-dc-text">{t("{owner} added you as an editor of {name}.", { owner: ownerName, name: bot.name })}</p>
              <p className="text-[13px] text-muted-foreground">{t("Only {owner} can delete {name}, manage editors, or change its Discord app, token or secrets.", { owner: ownerName, name: bot.name })}</p>
            </div>
            {lists}
          </div>
        ) : people ? lists : (
          <div className="grid gap-1">
            <p className="text-sm text-muted-foreground">{t("Editors help you build {name}. They can change its code and publish it.", { name: bot.name })}</p>
            {/* Where someone moving to a new Discord account looks first. */}
            {bot.banned ? null : <p className="text-sm text-muted-foreground">{t("Moving to a new Discord account? Add that account as an editor, then transfer {name} to it.", { name: bot.name })}</p>}
          </div>
        )}
        {/* The tab's main action, in the same place whatever the list shows. Not for a banned bot: it gets no editor links. */}
        {owner && !bot.banned ? (
          <div id="add-editor">
            <Button ref={addButton} variant="blurple" className={small} onClick={() => setDialog({})}>
              <Plus aria-hidden />
              {t("Add an editor")}
            </Button>
          </div>
        ) : null}
        {!owner ? (
          <div>
            <Button variant="text-link" className={cn(small, "px-0 text-dc-red-text pointer-coarse:px-0")} onClick={() => setConfirm({ kind: "leave" })}>{t("Leave {name}", { name: bot.name })}</Button>
          </div>
        ) : people ? (
          <>
            <Disclosure label={t("How editing together works")}>
              <p className="text-[13px] text-muted-foreground">{t("Each editor asks camel-builder for changes in their own chat. Everyone can see what the others asked for.")}</p>
              <p className="text-[13px] text-muted-foreground">{t("Only you can delete {name}, manage editors, or change its Discord app, token or secrets.", { name: bot.name })}</p>
            </Disclosure>
            {/* With one editor, their own Remove says the same. */}
            {view.collaborators.length >= 2 ? (
              <div className="-mt-2 flex justify-end max-sm:justify-start">
                <Button variant="text-link" className={cn(small, "px-0 text-dc-red-text")} onClick={() => setConfirm({ kind: "all" })}>{t("Remove all editors")}</Button>
              </div>
            ) : null}
          </>
        ) : bot.banned ? null : (
          <p className="text-[13px] text-muted-foreground">
            {t("Want people to use {name} instead?", { name: bot.name })}{" "}
            <button type="button" onClick={onUse} className="rounded-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
              {t("Let people use it")}
            </button>
          </p>
        )}
        {owner ? (
          <AddEditorDialog
            bot={bot}
            adding={dialog}
            onClose={() => setDialog(null)}
            focus={dialogFocus}
            secrets={secrets.data?.secrets ?? []}
            onMade={() => settle()}
            onSecrets={() => {
              setDialog(null);
              onSecrets();
            }}
          />
        ) : null}
        <ConfirmDialog
          open={confirm !== null}
          busy={busy}
          onClose={() => setConfirm(null)}
          returnFocus={removed}
          fallbackFocus={addButton}
          title={asked?.kind === "remove" ? t("Remove {person} from {name}?", { person: nameOf(asked.person, t), name: bot.name })
            : asked?.kind === "all" ? t("Remove all editors from {name}?", { name: bot.name })
            : t("Leave {name}?", { name: bot.name })}
          line={asked?.kind === "remove" ? [t("They lose access now. Their changes stay. To undo them, publish an older version from Versions."), goWith(asked.person.secrets ?? 0)].filter(Boolean).join(" ")
            : asked?.kind === "all" ? [t("They lose access now, and unused links stop working. You stay the owner."), goWith(view.collaborators.reduce((sum, person) => sum + (person.secrets ?? 0), 0)), transfer ? t("The transfer to {person} ends too.", { person: nameOf(transfer.to, t) }) : null].filter(Boolean).join(" ")
            : [t("You lose access now. {owner} can add you again later.", { owner: ownerName }), mineGo(view.collaborators.find((person) => person.id === me?.id)?.secrets ?? 0)].filter(Boolean).join(" ")}
          action={asked?.kind === "remove" ? t("Remove") : asked?.kind === "all" ? t("Remove all") : t("Leave")}
          onConfirm={() => {
            if (!asked) return;
            if (asked.kind === "remove") remove.mutate(asked.person);
            else if (asked.kind === "all") removeAll.mutate();
            else if (me) remove.mutate({ id: me.id, name: me.name, username: null });
          }}
        />
      </div>
      {/* Who changed what: a layer deeper, in its own modal, not in this list of people. */}
      <HistoryRow bot={bot} />
    </>
  );
}

/** One of Discord's member-list groups: its small uppercase header ("EDITORS — 2"), then its rows. */
function Group({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <div className="grid gap-1">
      <h3 id={id} className="text-xs font-semibold tracking-[0.02em] text-muted-foreground uppercase">{title}</h3>
      <ul aria-labelledby={id} className="grid">{children}</ul>
    </div>
  );
}

/** Discord's role colours for the tags' dots: the owner gold, an editor blurple, a waiting link grey, an ended one red. */
const ROLE_DOT = { owner: "bg-gold", editor: "bg-brand", waiting: "bg-[#80848e]", ended: "bg-dc-red-text" } as const;

/**
 * A row of Discord's member list: picture, name and a role tag, a muted line under them, and its buttons (on a phone,
 * under the line). `muted`: a link nobody has used yet, shown as Discord shows an offline member.
 */
function PersonRow({ face, name, after, role, tag, more, note, alert, muted = false, actions }: {
  face: ReactNode;
  name: string;
  /** After the name, in its line ("(you)"). */
  after?: ReactNode;
  role: keyof typeof ROLE_DOT;
  tag: string;
  /** A second tag after the role's (Becoming owner). */
  more?: ReactNode;
  note?: string | null;
  /** A line under the note: what stops something now (in the warning colour). */
  alert?: ReactNode;
  muted?: boolean;
  actions?: ReactNode;
}) {
  return (
    // On a phone, where its lines wrap, the picture stays beside the name, as Discord's messages have it.
    <li className="flex min-h-14 flex-wrap items-center gap-x-3 gap-y-2 border-t py-2 first:border-t-0 max-sm:items-start max-sm:py-3">
      {face}
      <div className="grid min-w-0 flex-1">
        {/* Tags go under the name when there's no room beside it, rather than cutting a short name to "S…". */}
        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
          <span className={cn("max-w-full truncate text-base leading-5 font-semibold", muted ? "text-dc-subtle" : "text-dc-strong")}>{name}{after ? <> {after}</> : null}</span>
          <span className="inline-flex h-5 flex-none items-center gap-1 rounded-[4px] bg-dc-tile px-1.5 text-xs font-medium text-dc-text">
            <span aria-hidden className={cn("size-2 rounded-full", ROLE_DOT[role])} />
            {tag}
          </span>
          {more}
        </span>
        {note ? <span className="text-[13px] leading-[18px] text-pretty text-muted-foreground">{note}</span> : null}
        {alert}
      </div>
      {/* On a phone, under the line from the picture's edge (as a notice's); buttons that don't fit side by side go under
          each other, never past the card. */}
      {actions ? <div className="flex flex-none flex-wrap items-center justify-end gap-2 max-sm:basis-full max-sm:justify-start">{actions}</div> : null}
    </li>
  );
}

/**
 * Add an editor, Discord's small modal: their Discord username, then the link for them (`adding.made`: a row's New
 * link opens it there). The link is shown once (the server keeps only its hash); closed without copying, the row's New
 * link makes another. Closing puts the focus back on Add an editor (what opened it may be a row that's gone). On a
 * phone it sits near the top, so its buttons stay above the keyboard.
 */
function AddEditorDialog({ bot, adding, onClose, focus, secrets, onMade, onSecrets }: {
  bot: Bot;
  adding: Adding | null;
  onClose: () => void;
  focus: ReturnType<typeof useLinkedDialog>;
  secrets: BotSecret[];
  onMade: () => void;
  onSecrets: () => void;
}) {
  // The part of the screen a phone's keyboard leaves: the dialog fits there, its middle scrolling, so its buttons show.
  const [visible, setVisible] = useState<number | null>(null);
  const open = adding !== null;
  useEffect(() => {
    const view = window.visualViewport;
    if (!open || !view) return;
    const fit = () => setVisible(view.height);
    fit();
    view.addEventListener("resize", fit);
    return () => view.removeEventListener("resize", fit);
  }, [open]);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent
        showCloseButton={false}
        className={cn(modalContent(false), "sm:max-w-[440px] max-sm:top-4 max-sm:translate-y-0")}
        style={visible ? { maxHeight: `calc(${visible}px - 2rem)` } : undefined}
        tabIndex={-1}
        {...focus}
      >
        {/* Inside the content, so each opening starts afresh. */}
        <AddEditorSteps bot={bot} start={adding ?? {}} secrets={secrets} onMade={onMade} onDone={onClose} onSecrets={onSecrets} />
        <ModalX />
      </DialogContent>
    </Dialog>
  );
}

const modalHead = "px-6 pt-[22px] pr-[56px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12";

function AddEditorSteps({ bot, start, secrets, onMade, onDone, onSecrets }: { bot: Bot; start: Adding; secrets: BotSecret[]; onMade: () => void; onDone: () => void; onSecrets: () => void }) {
  const { t, locale } = useI18n();
  const id = useId();
  const [typed, setTyped] = useState("");
  const [made, setMade] = useState<BotInvite | null>(start.made ?? null);
  const invite = useMutation({
    mutationFn: (username: string) => api.invite(bot.id, username),
    onSuccess: (next) => {
      setMade(next);
      onMade();
    },
  });
  if (made) {
    const username = made.invite.username;
    const days = Math.max(1, Math.round((Date.parse(made.expiresAt) - Date.now()) / 86_400_000));
    return (
      <>
        <div className={modalHead}>
          <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{t("Send this link to @{username}", { username })}</DialogTitle>
        </div>
        <div className={modalBody}>
          <div className="grid gap-2">
            <LinkField url={made.url} label={t("The link for @{username}", { username })} copyText={t("Copy")} icon={<Lock aria-hidden className="size-4 flex-none text-dc-subtle" />} autoFocusCopy />
            <DialogDescription className="text-sm text-muted-foreground">
              {t("It makes @{username} an editor of {name}. It works once, only for them, and ends in {days}.", {
                username, name: bot.name, days: new Intl.NumberFormat(locale, { style: "unit", unit: "day", unitDisplay: "long" }).format(days),
              })}
            </DialogDescription>
            {start.replaced && made === start.made ? <p className="text-sm text-muted-foreground">{t("Their old link doesn't work anymore.")}</p> : null}
          </div>
        </div>
        <div className={modalFooter}>
          <Button type="button" variant="grey" onClick={onDone}>{t("Done")}</Button>
        </div>
      </>
    );
  }
  const username = typed.trim().toLowerCase();
  const valid = USERNAME.test(username);
  const error = username && displayName(typed) ? t("That looks like a display name. Type their username, like lu.codes.")
    : username && neverAUsername(username) ? t("That doesn't look like a Discord username. It's the @name on their profile, with no spaces.")
    : invite.isError ? errorText(invite.error)
    : null;
  const hostsWarning = editorHostsWarning(secrets, locale);
  // "Secrets" in the sentence opens Settings' Secrets row (the dialog closes).
  const withLink = (sentence: string) => {
    const [before, after] = sentence.split("{link}");
    return (
      <>
        {before}
        <button type="button" onClick={onSecrets} className="rounded-sm font-medium text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {t("Secrets")}
        </button>
        {after}
      </>
    );
  };
  return (
    <form
      noValidate
      aria-busy={invite.isPending}
      className="flex min-h-0 flex-1 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        if (valid && !invite.isPending) invite.mutate(username);
      }}
    >
      <div className={modalHead}>
        <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{t("Add an editor")}</DialogTitle>
        <DialogDescription className="mt-1.5 text-sm text-muted-foreground">{t("They can change anything in {name}, including its code, and publish it.", { name: bot.name })}</DialogDescription>
      </div>
      <div className={modalBody}>
        <div className="grid gap-2">
          <label htmlFor={`${id}-name`} className="text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase">{t("Their Discord username")}</label>
          <div className="flex h-10 items-center rounded-[8px] border border-input bg-dc-field focus-within:border-brand has-[[aria-invalid=true]]:border-dc-red-text">
            <span aria-hidden className="pl-3 text-base text-dc-faint">@</span>
            <input
              id={`${id}-name`}
              value={typed}
              // Pasted with its @, the box's own @ stands for it.
              onChange={(event) => {
                setTyped(event.target.value.replace(/^\s*@+/, ""));
                invite.reset();
              }}
              placeholder={t("username")}
              maxLength={40}
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              enterKeyHint="go"
              aria-invalid={error ? true : undefined}
              aria-describedby={error ? `${id}-error` : `${id}-hint`}
              className="h-full min-w-0 flex-1 bg-transparent pr-3 pl-0.5 text-base text-dc-strong outline-none placeholder:text-dc-faint"
            />
          </div>
          {/* The error takes the hint's place, in room kept for two lines, so the dialog doesn't jump. */}
          <div className="min-h-9 text-[13px] leading-[18px]">
            {error ? <p id={`${id}-error`} role="alert" className="text-dc-red-text">{error}</p>
              : <p id={`${id}-hint`} className="text-muted-foreground">{t("Their username, like lu.codes. Not their display name.")}</p>}
          </div>
        </div>
        <div className="flex gap-2.5 rounded-[8px] border border-warning bg-warning/10 px-3 py-2.5 text-sm text-dc-text">
          <TriangleAlert aria-hidden className="mt-px size-[18px] flex-none text-warning" />
          <div className="grid gap-1">
            <p className="font-semibold text-dc-strong">{t("Only add someone you know.")}</p>
            {secrets.length ? <p>{t("They can't see {name}'s secrets, like API keys, but code they add can use them.", { name: bot.name })}</p> : null}
            {hostsWarning ? <p>{withLink(hostsWarning)}</p> : null}
          </div>
        </div>
      </div>
      <div className={modalFooter}>
        <DialogClose asChild>
          <Button type="button" variant="text-link">{t("Cancel")}</Button>
        </DialogClose>
        <Button type="submit" variant="blurple" disabled={!valid || invite.isPending || invite.isError}>{t("Create link")}</Button>
      </div>
    </form>
  );
}

/**
 * Discord's confirm modal: what happens, Cancel and the red button. It stays open while it works. `returnFocus`: set
 * when what opened it is gone (a removed row), so the focus goes to `fallbackFocus` instead.
 */
function ConfirmDialog({ open, busy, title, line, action, onConfirm, onClose, returnFocus, fallbackFocus }: {
  open: boolean;
  busy: boolean;
  title: string;
  line: string;
  action: string;
  onConfirm: () => void;
  onClose: () => void;
  returnFocus: RefObject<boolean>;
  fallbackFocus: RefObject<HTMLButtonElement | null>;
}) {
  const { t } = useI18n();
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && !busy && onClose()}>
      <AlertDialogContent
        className={cn(modalContent(false), "data-[size=default]:sm:max-w-[440px]")}
        onCloseAutoFocus={(event) => {
          if (!returnFocus.current) return;
          returnFocus.current = false;
          event.preventDefault();
          fallbackFocus.current?.focus();
        }}
      >
        <div className="grid gap-3 px-6 pt-[22px] pb-6 max-sm:px-4 max-sm:pt-5 max-sm:pb-5">
          <AlertDialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{title}</AlertDialogTitle>
          <AlertDialogDescription className="text-base leading-[22px] text-dc-text">{line}</AlertDialogDescription>
        </div>
        <div className={modalFooter}>
          <AlertDialogCancel variant="text-link" disabled={busy}>{t("Cancel")}</AlertDialogCancel>
          <Button type="button" variant="danger" className="min-w-24" disabled={busy} onClick={onConfirm}>{action}</Button>
        </div>
      </AlertDialogContent>
    </AlertDialog>
  );
}

const STATUS: Record<BotActivity["briefs"][number]["status"], string> = {
  queued: "Waiting", running: "Working on it", done: "Done", failed: "Couldn't finish", asked_back: "Has questions", stopped: "Stopped",
};

/**
 * Activity → who's working on what, for a shared bot: each change asked of its manager agent, newest first, by whom and
 * how it's going, with its one line once it's done. Never anyone's messages.
 */
export function SharedActivity({ bot }: { bot: Bot }) {
  const query = useQuery({ queryKey: ["bots", bot.id, "activity"], queryFn: () => api.botActivity(bot.id), refetchInterval: 15_000 });
  return query.data ? <ActivityList activity={query.data} /> : null;
}

function ActivityList({ activity }: { activity: BotActivity }) {
  const { t, locale } = useI18n();
  return (
    <section className="grid gap-2 rounded-xl border bg-card px-4 py-3.5">
      <b className="text-sm font-semibold text-dc-strong"><T source={"Who's working on what"} /></b>
      {activity.objective ? <p className="text-sm text-muted-foreground">{t("Working toward: {objective}", { objective: activity.objective })}</p> : null}
      {activity.briefs.length ? (
        <ul className="grid gap-2">
          {activity.briefs.map((brief) => (
            <li key={brief.id} className="grid gap-0.5 text-sm">
              <span className="text-dc-strong">
                {brief.requester.name ?? brief.requester.id} <span className="text-muted-foreground">· {t(STATUS[brief.status])} · {ago(Date.parse(brief.createdAt), Date.now(), locale)}</span>
              </span>
              {brief.summary ? <span className="text-muted-foreground">{brief.summary}</span> : null}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground"><T source={"Nobody has asked for a change yet."} /></p>
      )}
    </section>
  );
}
