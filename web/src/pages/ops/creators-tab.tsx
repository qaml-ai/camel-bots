import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ChevronDown, ExternalLink } from "lucide-react";
import { Fragment, useEffect, useId, useState, type ReactNode } from "react";
import { toast } from "sonner";
import { api, type OpsCreatorAction, type OpsCreatorApplication, type OpsCreatorDeclined, type OpsCreatorRow, type OpsCreatorVideo, type OpsCreatorWaitingVideo } from "@/api";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { count, money, shortDay } from "@/lib/ops";
import { cn } from "@/lib/utils";
import { CREATORS, CREATOR_NOTE_MAX, CREATOR_PLATFORM_NAMES, DECLINE_REASONS, DECLINE_WORDS, VIDEO_REASONS, creatorProfile, type VideoReason } from "@shared/creators";
import { Stat } from "./charts";
import { Card, Empty, FOCUS, Figure, Hint, OPS_OPTIONS, SectionHead, Table, opsKey } from "./parts";

/**
 * Creators (docs/creators.md): applications and weekly videos waiting for an answer, each with a note the team can add
 * to camelBot's DM; every creator, what their code brought in and what their AI cost; then what was decided: videos
 * of the last 14 days and every declined application, with the reasons and notes sent. The `creators` tool's rows; the
 * buttons are POST /api/ops/creators/:user, each an ops event with who pressed it. The links are what applicants typed:
 * the site's name shows beside each, and they open in a new tab with nothing passed on.
 */

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};
/** "Nov 4": the UTC day, short, as the dashboard's other dates. */
const day = (at: string) => shortDay(at.slice(0, 10));
const DAY = 86_400_000;
/** +7 days: a week added to their date, or to now once it has passed. */
const weekFrom = (from: number, until: string | null) => day(new Date(Math.max(from, until ? Date.parse(until) : 0) + CREATORS.weekDays * DAY).toISOString());
/** Approving: a week from now, or their date if that's later. Never shorter. */
const approvedUntil = (until: string | null) => day(new Date(Math.max(Date.now() + CREATORS.weekDays * DAY, until ? Date.parse(until) : 0)).toISOString());
/** The catch-all reason last. */
const ordered = (reasons: readonly VideoReason[]) => [...reasons.filter((reason) => reason !== "other"), ...(reasons.includes("other") ? ["other" as const] : [])];
/** A menu of camelBot's words: long ones wrap, so it stays on a phone's screen. */
const REASON_MENU = "max-w-[19rem] sm:max-w-[22rem]";
/** A video's reasons: "not yours" only where whose it is is in question (it added a profile, or its owner wasn't checked). */
const videoReasons = (video: { new_profile: unknown; author_check: OpsCreatorVideo["author_check"] }) =>
  VIDEO_REASONS.filter((reason) => reason !== "not_yours" || !!video.new_profile || video.author_check === "unchecked");
/** "1 live bot", "2 live bots": the number stands out from its words. */
const counted = (value: number, one: string, many: string) => (
  <>
    <span className="font-medium text-foreground">{count(value)}</span> {value === 1 ? one : many}
  </>
);

function useAct() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ user, done: _done, ...action }: { user: string; done: string } & OpsCreatorAction) => api.opsCreator(user, action),
    onSuccess: (_answer, { done }) => {
      toast.success(done);
      return client.invalidateQueries({ queryKey: opsKey("creators") });
    },
    onError: () => toast.error("That didn't work. Refresh and try again."),
  });
}

/** A link to another site, as the dashboard's links: the text's own colour, underlined faintly, a new tab. */
function Out({ href, title, className, children }: { href: string; title?: string; className?: string; children: ReactNode }) {
  return (
    <a
      href={href} target="_blank" rel="noreferrer noopener" title={title}
      className={cn("inline-flex max-w-full items-baseline gap-1 rounded underline decoration-input underline-offset-[3px] hover:text-dc-strong hover:decoration-muted-foreground", FOCUS, className)}
    >
      <span className="min-w-0 truncate">{children}</span>
      <ExternalLink aria-hidden className="size-3 flex-none self-center text-dc-faint" />
    </a>
  );
}

/** A short state in a rounded outline, as the tab's pills (no margin of its own, so a row of them lines up). */
function Tag({ children, tone, title }: { children: ReactNode; tone?: "ok" | "bad" | "warn" | "muted"; title?: string }) {
  return (
    <span
      title={title}
      className={cn(
        "inline-flex items-center rounded-full border px-1.5 text-[11px] leading-[18px] whitespace-nowrap text-foreground",
        tone === "ok" && "text-success", tone === "bad" && "text-dc-red-text", tone === "warn" && "text-warning", tone === "muted" && "text-muted-foreground",
      )}
    >
      {children}
    </span>
  );
}

/** Their Discord profile, to find them: the @name when we know it. Test users have no profile. */
function Discord({ person }: { person: { username: string | null; discord_url: string | null } }) {
  const name = person.username ? `@${person.username}` : "Discord profile";
  if (!person.discord_url) return person.username ? <span className="text-xs text-muted-foreground">{name}</span> : null;
  return <Out href={person.discord_url} title="Their Discord profile" className="text-xs text-muted-foreground">{name}</Out>;
}

/** A waiting item's name line: who they are, their Discord, whatever else, and when it came in at the far end (under them on a phone). */
function Who({ person, aside, children }: { person: { name: string; username: string | null; discord_url: string | null }; aside: string; children?: ReactNode }) {
  return (
    <div className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5">
      <span className="min-w-0 text-sm font-semibold wrap-anywhere text-dc-strong">{person.name}</span>
      <Discord person={person} />
      {children}
      <span className="text-xs whitespace-nowrap text-muted-foreground max-sm:basis-full sm:ml-auto sm:pl-2">{aside}</span>
    </div>
  );
}

/** A waiting item's facts: a label, then what it says, row by row (on a phone, each label above what it says). */
function Facts({ children }: { children: ReactNode }) {
  return <dl className="grid gap-y-2 sm:grid-cols-[5.25rem_minmax(0,1fr)] sm:items-baseline sm:gap-x-3 sm:gap-y-1.5">{children}</dl>;
}
function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-0.5 sm:contents">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-[13px] text-foreground">{children}</dd>
    </div>
  );
}

type Profile = OpsCreatorRow["profiles"][number];
/** A claimed profile as people say it: the app and the @name; another site by its link. */
const profileName = (profile: Profile) => `${CREATOR_PLATFORM_NAMES[profile.platform]} ${profile.platform === "other" ? host(profile.url) : `@${profile.handle}`}`;

function Profiles({ profiles }: { profiles: Profile[] }) {
  return (
    <span className="flex flex-wrap gap-x-3 gap-y-0.5">
      {profiles.map((profile) => <Out key={profile.url} href={profile.url}>{profileName(profile)}</Out>)}
    </span>
  );
}

/** Whose video it is: matched to their profiles from the link or the platform, or left for a person to look at. */
function Owner({ author, check }: { author: string | null; check: OpsCreatorVideo["author_check"] }) {
  if (check === "unchecked" || !author) {
    return (
      <span className="inline-flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
        <Tag tone="warn">Owner not checked</Tag>
        Make sure it's from one of their profiles.
      </span>
    );
  }
  return (
    <span className="inline-flex items-baseline gap-1 text-xs text-muted-foreground">
      <Check aria-hidden className="size-3 flex-none self-center text-success" />
      By @{author}, one of their profiles
    </span>
  );
}

/** The video, and whose it is. One that added a profile says by whom, for the New profile row to check. */
function Video({ url, author, check, added }: { url: string; author: string | null; check: OpsCreatorVideo["author_check"]; added?: Profile | null }) {
  return (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <Out href={url} className="font-medium">{host(url)}</Out>
      {added ? (
        <span className="inline-flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
          <Tag tone="warn">New profile</Tag>
          By @{added.handle}
        </span>
      ) : (
        <Owner author={author} check={check} />
      )}
    </span>
  );
}

const profileKey = (profile: Profile) => creatorProfile(profile.platform, profile.url)?.key;
/**
 * The profile a waiting video added, held while it waits: the same person as their other profiles, or not. Saying
 * their code in the video is what shows it.
 */
function AddedProfile({ profile, profiles, code }: { profile: Profile; profiles: Profile[]; code: string }) {
  const others = profiles.filter((other) => profileKey(other) !== profileKey(profile));
  return (
    <span className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
      <Out href={profile.url}>{profileName(profile)}</Out>
      <span className="text-xs text-muted-foreground">
        Added with this video.{" "}
        {others.length ? (
          <>
            Check it's the same person as{" "}
            {others.map((other, index) => (
              <Fragment key={other.url}>{index ? (index === others.length - 1 ? " or " : ", ") : ""}<Out href={other.url}>{profileName(other)}</Out></Fragment>
            ))}
            .{" "}
          </>
        ) : null}
        It counts only if the video says their code, {code}.
      </span>
    </span>
  );
}

/** What camelBot said, and the team's own words under it. */
function Said({ reason, note }: { reason: VideoReason | null; note: string | null }) {
  return (
    <>
      {reason && !(reason === "other" && note) ? <p className="text-muted-foreground">Reason: {DECLINE_WORDS[reason]}</p> : null}
      {note ? <p className="border-l-2 border-input pl-2 whitespace-pre-line wrap-anywhere text-dc-text">{note}</p> : null}
    </>
  );
}

/**
 * The answer to something waiting: what yes and no each do, an optional note for camelBot's DM, then yes, or no with a
 * reason. The note goes with whichever is pressed. With "other", camelBot sends the note in place of the reason's
 * words. What each does comes first, so the open reason menu never covers it. Beside the facts from lg, under them on a
 * phone, where each line runs on after its button's name.
 */
function Decide({ yes, no, menu, reasons, effects, busy, onYes, onNo }: {
  yes: string; no: string; menu: string; reasons: readonly VideoReason[]; effects: { yes: string; no: string }; busy: boolean;
  onYes: (note: string | undefined) => void; onNo: (reason: VideoReason, note: string | undefined) => void;
}) {
  const id = useId();
  const [note, setNote] = useState("");
  const typed = note.trim() ? note : undefined;
  const effect = (label: string, words: string, key: "yes" | "no") => (
    <div className="sm:contents">
      <dt className="font-medium text-foreground max-sm:inline">{label}</dt>{" "}
      <dd id={`${id}-${key}`} className="text-muted-foreground max-sm:inline">{words}</dd>
    </div>
  );
  return (
    <div className="grid content-start gap-2.5 sm:max-lg:border-t sm:max-lg:pt-3 lg:border-l lg:pl-4">
      <dl className="grid gap-y-0.5 text-xs sm:grid-cols-[auto_minmax(0,1fr)] sm:gap-x-2">
        {effect(yes, effects.yes, "yes")}
        {effect(no, effects.no, "no")}
      </dl>
      <Textarea
        aria-label="Note for camelBot's DM"
        placeholder={"Note for camelBot's DM (optional).\nWhat worked, or what to change."}
        maxLength={CREATOR_NOTE_MAX}
        rows={2}
        value={note}
        onChange={(event) => setNote(event.target.value)}
        className="min-h-9 resize-none py-1.5 md:text-[13px]"
      />
      <div className="flex gap-2">
        <Button size="sm" variant="blurple" disabled={busy} aria-describedby={`${id}-yes`} className="max-sm:flex-1" onClick={() => onYes(typed)}>{yes}</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="grey" disabled={busy} aria-describedby={`${id}-no`} className="max-sm:flex-1">{no}<ChevronDown aria-hidden /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className={REASON_MENU}>
            <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{menu}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {ordered(reasons).map((reason) => (
              <DropdownMenuItem key={reason} onSelect={() => onNo(reason, typed)}>
                {reason === "other" && typed ? "Other. Send just my note." : DECLINE_WORDS[reason]}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </div>
  );
}

/**
 * One thing waiting: what we know on the left, the answer on the right (from lg; one above the other below it). In a
 * box of its own; on a phone, edge to edge with a line between, so the card's width goes to the words.
 */
function Item({ children }: { children: ReactNode }) {
  return <li className="grid gap-3 py-4 first:pt-0 last:pb-0 sm:rounded-lg sm:border sm:p-3 sm:first:pt-3 sm:last:pb-3 lg:grid-cols-[minmax(0,1fr)_minmax(20rem,25rem)] lg:gap-4">{children}</li>;
}

function Application({ row }: { row: OpsCreatorApplication }) {
  const act = useAct();
  const camelBots = [
    <>Joined {day(row.joined)}</>,
    counted(row.active_days, "active day", "active days"),
    counted(row.live_bots, "live bot", "live bots"),
    <>{counted(row.people_reached_7d, "person", "people")} reached this week</>,
  ];
  return (
    <Item>
      <div className="grid min-w-0 content-start gap-2.5">
        <Who person={row} aside={`Applied ${day(row.applied_at)}`}>
          <span className="text-xs text-muted-foreground">wants code <span className="font-medium text-foreground">{row.code}</span></span>
          {row.team ? <Tag tone="muted">Our team</Tag> : null}
        </Who>
        <Facts>
          <Fact label="Video"><Video url={row.video_url} author={row.video_author} check={row.video_check} /></Fact>
          <Fact label="Profiles">{row.profiles.length ? <Profiles profiles={row.profiles} /> : <span className="text-dc-faint">None</span>}</Fact>
          <Fact label="camelBots">
            <span className="text-muted-foreground">{camelBots.map((part, index) => <Fragment key={index}>{index ? " · " : ""}{part}</Fragment>)}</span>
          </Fact>
          {row.discord_account_days === null ? null : (
            <Fact label="Discord"><span className="text-muted-foreground">Account {counted(row.discord_account_days, "day", "days")} old</span></Fact>
          )}
        </Facts>
        <p className="text-xs text-muted-foreground">Check it says camelBot is a Discord bot builder, tags @usecamelAI and has #ad or #sponsored.</p>
      </div>
      <Decide
        yes="Approve"
        no="Decline"
        menu="Decline, and DM them this reason:"
        reasons={DECLINE_REASONS}
        effects={{ yes: `5× free AI until ${approvedUntil(null)}. camelBot DMs them.`, no: "camelBot DMs them the reason. They can apply again." }}
        busy={act.isPending}
        onYes={(note) => act.mutate({ user: row.id, action: "approve", note, done: `Approved ${row.name}.` })}
        onNo={(reason, note) => act.mutate({ user: row.id, action: "decline", reason, note, done: `Declined ${row.name}.` })}
      />
    </Item>
  );
}

/**
 * A weekly video waiting for us, beside their last ones to compare. Approving keeps their limits on a week from now. A
 * profile it added stays theirs with Approve and comes off with Don't count.
 */
function WaitingVideo({ row, profiles }: { row: OpsCreatorWaitingVideo; profiles: Profile[] }) {
  const act = useAct();
  const running = !!row.active_until && Date.parse(row.active_until) > Date.now();
  const added = row.new_profile;
  return (
    <Item>
      <div className="grid min-w-0 content-start gap-2.5">
        <Who person={row} aside={`Added ${day(row.added_at)}`}>
          <span className="text-xs text-muted-foreground">code <span className="font-medium text-foreground">{row.code}</span></span>
        </Who>
        <Facts>
          <Fact label="New video"><Video url={row.url} author={row.author} check={row.author_check} added={added} /></Fact>
          {added ? <Fact label="New profile"><AddedProfile profile={added} profiles={profiles} code={row.code} /></Fact> : null}
          <Fact label="Last videos">
            {row.previous.length ? (
              <span className="flex flex-wrap gap-x-3 gap-y-0.5">{row.previous.map((video) => <Out key={video.id} href={video.url}>{day(video.added_at)}</Out>)}</span>
            ) : (
              <span className="text-dc-faint">None</span>
            )}
          </Fact>
          <Fact label="Limits">
            {row.held ? (
              <span className="inline-flex flex-wrap items-baseline gap-x-1.5">
                <Tag tone="warn">Past their date</Tag>
                <span>It was {row.active_until ? day(row.active_until) : "?"}. Their limits stay on until you decide.</span>
              </span>
            ) : running ? `On until ${day(row.active_until!)}.` : `Ended${row.active_until ? ` ${day(row.active_until)}` : ""}.`}
          </Fact>
        </Facts>
        <p className="text-xs text-muted-foreground">Check it says camelBot is a Discord bot builder, tags @usecamelAI, has #ad or #sponsored and shows their code.</p>
      </div>
      <Decide
        yes="Approve"
        no="Don't count"
        menu="Don't count it, and DM them this reason:"
        reasons={videoReasons(row)}
        effects={{
          yes: `Limits on until ${approvedUntil(row.active_until)}.${added ? ` @${added.handle} stays on their profiles.` : ""} camelBot DMs them.`,
          no: `${row.held ? "Their limits end now." : "Their date stays the same."}${added ? ` @${added.handle} comes off their profiles.` : ""} camelBot DMs them.`,
        }}
        busy={act.isPending}
        onYes={(note) => act.mutate({ user: row.creator, action: "approve_video", video: row.id, note, done: `Approved ${row.name}'s video.` })}
        onNo={(reason, note) => act.mutate({ user: row.creator, action: "reject_video", video: row.id, reason, note, done: `Didn't count ${row.name}'s video.` })}
      />
    </Item>
  );
}

/** Waiting items shown before "Show all": the oldest first, so the page stays short when many wait. */
const QUEUE = 10;

/** A queue of things to answer, oldest first, ten at a time. */
function Queue<T extends { id: string }>({ label, rows, item }: { label: string; rows: T[]; item: (row: T) => ReactNode }) {
  const [all, setAll] = useState(false);
  return (
    <>
      <ul aria-label={label} className="grid divide-y sm:gap-2 sm:divide-y-0">{(all ? rows : rows.slice(0, QUEUE)).map((row) => <Fragment key={row.id}>{item(row)}</Fragment>)}</ul>
      {rows.length > QUEUE ? (
        <Button variant="grey" size="sm" className="mt-2.5" aria-expanded={all} onClick={() => setAll(!all)}>{all ? "Show fewer" : `Show all ${count(rows.length)}`}</Button>
      ) : null}
    </>
  );
}

const has = (query: string, ...texts: Array<string | null | undefined>) => !query.trim() || texts.some((text) => text?.toLowerCase().includes(query.trim().toLowerCase()));
const decision = { approved: <Tag tone="ok">Approved</Tag>, rejected: <Tag tone="bad">Not counted</Tag>, waiting: <Tag>Waiting</Tag> };
/** A person in a table cell: their name, then their Discord. */
const personCell = (row: { name: string; username: string | null; discord_url: string | null }) => (
  <span className="grid max-w-48 gap-0.5 whitespace-normal">
    <span className="wrap-anywhere text-dc-strong">{row.name}</span>
    <Discord person={row} />
  </span>
);
const videoCell = (url: string) => <Out href={url}>{host(url)}</Out>;
/** A table's row actions: small, at the right, and their first line level with the row's first line of text. */
const ROW_ACTIONS = "-my-1 flex items-center justify-end gap-2";
/**
 * The creators' row actions are as wide as Remove's confirmation, so pressing Remove moves nothing: Cancel lands where
 * Remove was, and no other row's buttons shift.
 */
const CREATOR_ACTIONS = cn(ROW_ACTIONS, "min-w-[15rem]");
const none = <span className="text-dc-faint">None</span>;

/**
 * Undo a creator's newest approval: it pulls their date back. Only while that date runs: after it, or while a newer video
 * holds their limits, it would DM them and change nothing.
 */
function Undo({ row }: { row: OpsCreatorVideo }) {
  const act = useAct();
  return (
    <div className={ROW_ACTIONS}>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button size="xs" variant="grey" disabled={act.isPending}>Undo approval<ChevronDown aria-hidden /></Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className={REASON_MENU}>
          <DropdownMenuLabel className="max-w-64 text-xs font-normal text-muted-foreground">Undo it. Their date moves back to a week after their approval before this one, which can end their limits now. camelBot DMs them this reason:</DropdownMenuLabel>
          <DropdownMenuSeparator />
          {ordered(videoReasons(row)).map((reason) => (
            <DropdownMenuItem key={reason} onSelect={() => act.mutate({ user: row.creator, action: "reject_video", video: row.id, reason, done: `Undid the approval of ${row.name}'s video.` })}>{DECLINE_WORDS[reason]}</DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/** Videos of the last 14 days, newest decision first, ten at a time, searchable: what we decided and what we told them. */
function Reviewed({ rows, creators }: { rows: OpsCreatorVideo[]; creators: OpsCreatorRow[] }) {
  const [state, setState] = useState<"all" | "approved" | "rejected">("all");
  // Newest first: the first approved video of each creator is the one whose approval set their date.
  const undo = new Set<string>(), seen = new Set<string>();
  for (const row of [...rows].sort((a, b) => b.added_at.localeCompare(a.added_at))) {
    if (row.state !== "approved" || seen.has(row.creator)) continue;
    seen.add(row.creator);
    const creator = creators.find((c) => c.id === row.creator);
    if (creator?.status === "approved" && !creator.held) undo.add(row.id);
  }
  const chips = [
    { key: "all" as const, label: "All", value: rows.length },
    { key: "approved" as const, label: "Approved", value: rows.filter((row) => row.state === "approved").length },
    { key: "rejected" as const, label: "Not counted", value: rows.filter((row) => row.state === "rejected").length },
  ];
  return (
    <Table
      label="Reviewed videos" rows={rows} initial={{ key: "decided_at", dir: -1 }} more={QUEUE} maxHeight="none" search="Search names, codes or notes" empty="No videos match."
      filter={(list, search) => list.filter((row) => (state === "all" || row.state === state) && has(search.query, row.name, row.username, row.code, row.note, row.decided_by))}
      above={
        <div role="group" aria-label="Show videos by decision" className="mb-2.5 flex flex-wrap gap-1.5">
          {chips.map((chip) => (
            <button
              key={chip.key} type="button" aria-pressed={state === chip.key} onClick={() => setState(chip.key)}
              className={cn(
                "rounded-full border border-input px-2.5 py-0.5 text-xs whitespace-nowrap text-muted-foreground hover:bg-white/[0.04] hover:text-foreground",
                "aria-pressed:border-brand aria-pressed:bg-brand-soft aria-pressed:text-dc-strong", FOCUS,
              )}
            >
              {chip.label}
              <span className="ml-1 text-dc-faint tabular-nums">{count(chip.value)}</span>
            </button>
          ))}
        </div>
      }
      columns={[
        { key: "name", label: "Creator", cell: personCell },
        { key: "url", label: "Video", fixed: true, cell: (row) => videoCell(row.url) },
        { key: "added_at", label: "Added", cell: (row) => day(row.added_at) },
        {
          key: "decided_at", label: "Decided",
          cell: (row) => (
            <span className="grid justify-items-start gap-0.5">
              {decision[row.state]}
              <span className="text-muted-foreground">{row.decided_at ? day(row.decided_at) : ""}{row.decided_by ? ` by ${row.decided_by}` : ""}</span>
            </span>
          ),
        },
        { key: "note", label: "Reason and note", wrap: true, fixed: true, cell: (row) => row.state === "rejected" || row.note ? <span className="grid gap-1"><Said reason={row.state === "rejected" ? row.reason ?? "other" : null} note={row.note} /></span> : none },
        { key: "undo", label: "", fixed: true, cell: (row) => undo.has(row.id) ? <Undo row={row} /> : null },
      ]}
    />
  );
}

/** Every declined application, newest first, ten at a time, searchable. */
function DeclinedTable({ rows }: { rows: OpsCreatorDeclined[] }) {
  return (
    <Table
      label="Declined applications" rows={rows} initial={{ key: "decided_at", dir: -1 }} more={QUEUE} maxHeight="none" search="Search names, codes or notes" empty="Nobody matches."
      filter={(list, search) => list.filter((row) => has(search.query, row.name, row.username, row.code, row.note, ...row.profiles.map((p) => p.handle)))}
      columns={[
        { key: "name", label: "Person", cell: (row) => <span className="grid gap-0.5">{personCell(row)}<span className="text-muted-foreground">{row.profiles.map(profileName).join(", ")}</span></span> },
        { key: "video_url", label: "Video", fixed: true, cell: (row) => videoCell(row.video_url) },
        { key: "applied_at", label: "Applied", cell: (row) => day(row.applied_at) },
        { key: "decided_at", label: "Declined", cell: (row) => <span className="grid gap-0.5"><span>{row.decided_at ? day(row.decided_at) : "?"}</span><span className="text-muted-foreground">{row.decided_by ? `by ${row.decided_by}` : ""}</span></span> },
        { key: "reason", label: "Reason and note", wrap: true, cell: (row) => <span className="grid gap-1"><Said reason={row.reason} note={row.note} /></span> },
      ]}
    />
  );
}

/** What their limits are doing now. */
function Limits({ row }: { row: OpsCreatorRow }) {
  if (row.status === "removed") return <Tag tone="bad">Removed</Tag>;
  if (row.held) return <Tag tone="warn">Video waiting, past {row.active_until ? day(row.active_until) : "their date"}</Tag>;
  if (row.status === "ended") return <Tag tone="muted">Ended {row.active_until ? day(row.active_until) : ""}</Tag>;
  return (
    <span className="inline-flex flex-wrap gap-1">
      <Tag tone="ok">Until {row.active_until ? day(row.active_until) : "?"}</Tag>
      {row.waiting ? <Tag>Video waiting</Tag> : null}
    </span>
  );
}

function CreatorActions({ row }: { row: OpsCreatorRow }) {
  const act = useAct();
  const [sure, setSure] = useState(false);
  // The confirmation goes away by itself: a later click on the same spot can't remove anyone.
  useEffect(() => {
    if (!sure) return;
    const timer = setTimeout(() => setSure(false), 6_000);
    return () => clearTimeout(timer);
  }, [sure]);
  const extended = weekFrom(Date.now(), row.active_until);
  if (row.status === "removed") return null;
  return sure ? (
    <div className={CREATOR_ACTIONS}>
      <Button size="xs" variant="danger" disabled={act.isPending} onClick={() => act.mutate({ user: row.id, action: "remove", done: `Removed ${row.name}. camelBot DMed them.` })}>Yes, remove and DM them</Button>
      <Button size="xs" variant="grey" onClick={() => setSure(false)}>Cancel</Button>
    </div>
  ) : (
    <div className={CREATOR_ACTIONS}>
      <Button size="xs" variant="grey" disabled={act.isPending} title={`Limits on until ${extended}. No DM.`}
        onClick={() => act.mutate({ user: row.id, action: "extend", days: CREATORS.weekDays, done: `${row.name}'s limits are on until ${extended}. No DM sent.` })}>
        +{CREATORS.weekDays} days, no DM
      </Button>
      <Button size="xs" variant="ghost" title="Only for abuse. Ends their account and code for good." className="text-muted-foreground hover:text-dc-red-text focus-visible:text-dc-red-text" onClick={() => setSure(true)}>Remove</Button>
    </div>
  );
}

/** A creator's row, opened: where they post, and their last videos with what we decided and told them. */
function CreatorDetail({ row }: { row: OpsCreatorRow }) {
  const more = row.videos + (row.waiting ? 1 : 0) > row.history.length;
  return (
    <div className="grid max-w-3xl gap-3 text-xs">
      <dl className="grid grid-cols-[5.25rem_minmax(0,1fr)] items-baseline gap-x-3 gap-y-1">
        <dt className="text-muted-foreground">Profiles</dt>
        <dd className="text-[13px]">{row.profiles.length ? <Profiles profiles={row.profiles} /> : none}</dd>
        <dt className="text-muted-foreground">Approved</dt>
        <dd>{row.approved_at ? day(row.approved_at) : "Not approved"} · {counted(row.videos, "approved video", "approved videos")}</dd>
      </dl>
      {row.history.length ? (
        <div className="overflow-x-auto">
          <table aria-label={`${row.name}'s last videos`} className="w-full border-separate border-spacing-0">
            <caption className="pb-1 text-left text-muted-foreground">{more ? `Their last ${count(row.history.length)} videos` : "Their videos"}</caption>
            <thead>
              <tr className="text-left text-muted-foreground">
                <th scope="col" className="border-b py-1 pr-4 font-medium">Video</th>
                <th scope="col" className="border-b py-1 pr-4 font-medium">Added</th>
                <th scope="col" className="border-b py-1 pr-4 font-medium">Decision</th>
                <th scope="col" className="border-b py-1 font-medium">Reason and note</th>
              </tr>
            </thead>
            <tbody>
              {row.history.map((video, index) => (
                // A line under each but the last: the opened row's own edge closes the list.
                <tr key={video.id} className={cn("align-top", index < row.history.length - 1 && "[&>td]:border-b")}>
                  <td className="py-1.5 pr-4 whitespace-nowrap">{videoCell(video.url)}</td>
                  <td className="py-1.5 pr-4 whitespace-nowrap">{day(video.added_at)}</td>
                  <td className="py-1.5 pr-4">{decision[video.state]}</td>
                  <td className="py-1.5">{video.state === "rejected" || video.note ? <span className="grid gap-1"><Said reason={video.state === "rejected" ? video.reason ?? "other" : null} note={video.note} /></span> : none}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
    </div>
  );
}

/** Every creator: sortable and searchable, ten at first; a row opens to their last videos. */
function CreatorsTable({ rows }: { rows: OpsCreatorRow[] }) {
  const numeric = (key: "views" | "signups" | "messaged" | "makers", label: string) => ({ key, label, numeric: true, cell: (row: OpsCreatorRow) => count(row[key]) });
  return (
    <Table
      label="Creators" rows={rows} initial={{ key: "active_until", dir: -1 }} more={QUEUE} maxHeight="none" search="Search creators" empty="Nobody matches."
      filter={(list, search) => list.filter((row) => has(search.query, row.name, row.username, row.code, ...row.profiles.map((p) => p.handle)))}
      expand={(row) => <CreatorDetail row={row} />}
      columns={[
        {
          key: "name", label: "Creator",
          cell: (row) => (
            <span className="flex max-w-52 min-w-36 flex-wrap items-baseline gap-x-1.5 gap-y-0.5 whitespace-normal">
              <span className="wrap-anywhere text-dc-strong">{row.name}</span>
              {row.flags.includes("idle_friends") ? <Tag tone="bad">idle_friends</Tag> : null}
              {row.team ? <Tag tone="muted">Our team</Tag> : null}
            </span>
          ),
          // A link can't sit in the row's open button: their Discord goes under it.
          after: (row) => <Discord person={row} />,
        },
        { key: "code", label: "Code", cell: (row) => <span className="font-medium">{row.code}</span> },
        { key: "active_until", label: "Limits", cell: (row) => <Limits row={row} /> },
        numeric("views", "Link views"),
        numeric("signups", "Signed up"),
        numeric("messaged", "Messaged"),
        numeric("makers", "Made a bot"),
        { key: "ai_usd_30d", label: "AI", sub: "30 days", hint: "What their AI cost in the last 30 days", numeric: true, cell: (row) => money(row.ai_usd_30d) },
        { key: "last_video_at", label: "Last approved video", cell: (row) => row.last_video_at ? day(row.last_video_at) : none },
        { key: "actions", label: "", fixed: true, cell: (row) => <CreatorActions row={row} /> },
      ]}
    />
  );
}

export function CreatorsTab() {
  const query = useQuery({ queryKey: opsKey("creators"), queryFn: () => api.ops.creators(), ...OPS_OPTIONS });
  const data = query.data;
  const s = data?.summary;
  const reviewed = data?.recent_videos.filter((row) => row.state !== "waiting") ?? [];
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      <SectionHead title="Creator program">Creators get 5× free AI while they post a new video about camelBot every week.</SectionHead>
      {s ? (
        <section aria-label="Creator program figures" className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
          <Stat label="Waiting for an answer" tone={s.pending + s.videos_waiting ? "warn" : undefined} sub={<>{count(s.pending)} {s.pending === 1 ? "application" : "applications"},<br />{count(s.videos_waiting)} {s.videos_waiting === 1 ? "video" : "videos"}</>}>{count(s.pending + s.videos_waiting)}</Stat>
          <Stat label="Limits on now" sub={`${count(s.ended)} ended, ${count(s.removed)} removed`}>{count(s.active)}</Stat>
          <Stat label="Signed up" sub="30 days">{count(s.signups_30d)}</Stat>
          <Stat label="Made a bot" sub="30 days">{count(s.makers_30d)}</Stat>
          <Stat label="Their AI" sub="30 days, all of it">{money(s.ai_usd_30d)}</Stat>
          <Stat label="AI per new maker" sub="The number to watch">{s.usd_per_maker_30d === null ? "None yet" : money(s.usd_per_maker_30d)}</Stat>
        </section>
      ) : null}

      <SectionHead title="Waiting for an answer">Oldest first. camelBot DMs them either way, with your note if you write one.</SectionHead>
      <Card title="Applications" query={query} figure={data ? <Figure value={count(data.pending.length)}>waiting</Figure> : null} note={`Is it a real video about camelBot? That's the whole question. No follower minimum. Approving starts ${CREATORS.weekDays} days of 5× free AI.`}>
        {data?.pending.length ? <Queue label="Applications" rows={data.pending} item={(row) => <Application row={row} />} /> : <Empty>Nobody's waiting. Each new application emails the team.</Empty>}
      </Card>
      <Card title="New videos" query={query} figure={data ? <Figure value={count(data.waiting_videos.length)}>waiting</Figure> : null} note={`Is it a new video about camelBot? Compare it with their last ones. Approving keeps their limits on ${CREATORS.weekDays} days from now. If they added it before their date, their limits stay on while it waits.`}>
        {data?.waiting_videos.length ? <Queue label="New videos" rows={data.waiting_videos} item={(row) => <WaitingVideo row={row} profiles={data.creators.find((creator) => creator.id === row.creator)?.profiles ?? []} />} /> : <Empty>No videos waiting. Each new video emails the team.</Empty>}
      </Card>

      <SectionHead title="Creators">What each creator's code brought in, and what their AI cost.</SectionHead>
      <Card title="All creators" query={query} figure={data ? <Figure value={count(data.creators.length)}>in all</Figure> : null} note={`Click a creator to see their last videos and our notes. An approved video keeps limits on ${CREATORS.weekDays} days. Without a new one they end by themselves, and the next approved video turns them back on. +${CREATORS.weekDays} days adds a week without a DM. Remove ends their account and code for good and DMs them. Only for abuse.`}>
        {data?.creators.length ? (
          <>
            <CreatorsTable rows={data.creators} />
            {data.creators.some((row) => row.flags.includes("idle_friends")) ? <Hint>idle_friends: 5 or more sign-ups, most of whom never messaged camel-builder. A sign of alts, for a person to look at.</Hint> : null}
            {data.creators.some((row) => row.team) ? <Hint>Our team: a camelBots team account, counted like anyone else.</Hint> : null}
          </>
        ) : (
          <Empty>No creators yet.</Empty>
        )}
      </Card>

      <SectionHead title="What we decided">Each video's answer and every declined application, with what camelBot told them.</SectionHead>
      <Card title="Reviewed videos" query={query} figure={data ? <Figure value={count(reviewed.length)}>in 14 days</Figure> : null} note="What we decided about each video added in the last 14 days, and the note we sent. Older ones are in each creator's row above. While a creator's limits run, their newest approval can be undone: it pulls their date back and DMs them why.">
        {reviewed.length ? <Reviewed rows={reviewed} creators={data?.creators ?? []} /> : <Empty>No reviewed videos in 14 days.</Empty>}
      </Card>
      <Card title="Declined applications" query={query} figure={data ? <Figure value={count(data.declined.length)}>in all</Figure> : null} note="What camelBot told them, and your note. They can post another video and apply again, and their profiles stay theirs.">
        {data?.declined.length ? <DeclinedTable rows={data.declined} /> : <Empty>Nobody declined yet.</Empty>}
      </Card>
    </div>
  );
}
