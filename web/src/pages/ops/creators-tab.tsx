import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ExternalLink } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { api, type OpsCreatorAction, type OpsCreatorApplication, type OpsCreatorRow, type OpsCreatorVideo } from "@/api";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { count, money } from "@/lib/ops";
import { CREATORS, CREATOR_DAILY_CREDITS, CREATOR_PLATFORM_NAMES, DECLINE_REASONS, DECLINE_WORDS, VIDEO_REASONS } from "@shared/creators";
import { referralDate } from "@shared/referral-copy";
import { Stat } from "./charts";
import { Card, Empty, Figure, Hint, OPS_OPTIONS, Pill, opsKey } from "./parts";

/**
 * Creators (docs/creators.md): who's waiting for an answer, with what they sent and how much they've used camelBot; the
 * weekly videos, which count at once and get a look after; then every creator, what their code brought in and what
 * their AI cost. The `creators` tool's rows; the buttons are
 * POST /api/ops/creators/:user, each an ops event with who pressed it. The links are what applicants typed: the site's
 * name shows beside each, and they open in a new tab with nothing passed on.
 */

const host = (url: string) => {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
};
const day = (at: string) => referralDate(at.slice(0, 10));

function useAct() {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ user, ...action }: { user: string } & OpsCreatorAction) => api.opsCreator(user, action),
    onSuccess: () => client.invalidateQueries({ queryKey: opsKey("creators") }),
    onError: () => toast.error("That didn't work. Refresh and try again."),
  });
}

function Sent({ label, url }: { label: string; url: string }) {
  return (
    <a href={url} target="_blank" rel="noreferrer noopener" className="inline-flex max-w-full items-center gap-1 text-[13px] text-dc-link hover:underline">
      <span className="truncate">{label}: {host(url)}</span>
      <ExternalLink aria-hidden className="size-3 flex-none" />
    </a>
  );
}

type Profile = OpsCreatorRow["profiles"][number];
/** A claimed profile as people say it: the app and the @name; another site by its link. */
const profileName = (profile: Profile) => `${CREATOR_PLATFORM_NAMES[profile.platform]} ${profile.platform === "other" ? host(profile.url) : `@${profile.handle}`}`;

function Profiles({ profiles }: { profiles: Profile[] }) {
  return (
    <p className="flex flex-wrap gap-x-3 gap-y-0.5">
      {profiles.map((profile) => (
        <a key={profile.url} href={profile.url} target="_blank" rel="noreferrer noopener" className="inline-flex max-w-full items-center gap-1 text-[13px] text-dc-link hover:underline">
          <span className="truncate">{profileName(profile)}</span>
          <ExternalLink aria-hidden className="size-3 flex-none" />
        </a>
      ))}
    </p>
  );
}

/** Whose video it is: matched to their profiles from the link or the platform, or left for a person to look at. */
function Owner({ author, check }: { author: string | null; check: OpsCreatorVideo["author_check"] }) {
  if (check === "unchecked" || !author) return <Pill>Owner not checked</Pill>;
  return <span className="text-xs text-muted-foreground">By @{author}, one of their profiles</span>;
}

function Application({ row }: { row: OpsCreatorApplication }) {
  const act = useAct();
  const facts = [
    `Joined ${day(row.joined)}`,
    `${count(row.active_days)} active days`,
    `${count(row.live_bots)} live bots`,
    `${count(row.people_reached_7d)} people reached this week`,
    ...(row.discord_account_days === null ? [] : [`Discord account ${count(row.discord_account_days)} days old`]),
  ];
  return (
    <li className="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="grid min-w-0 gap-0.5">
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-dc-strong">
          <span className="min-w-0 wrap-anywhere">{row.name}</span>
          <span className="text-xs font-normal text-muted-foreground">wants code {row.code}</span>
        </p>
        <Profiles profiles={row.profiles} />
        <span className="flex flex-wrap items-center gap-x-2"><Sent label="Video" url={row.video_url} /><Owner author={row.video_author} check={row.video_check} /></span>
        <p className="text-xs text-muted-foreground">{facts.join(" · ")}</p>
      </div>
      <div className="flex gap-2">
        <Button size="sm" variant="blurple" disabled={act.isPending} onClick={() => act.mutate({ user: row.id, action: "approve" })}>Approve</Button>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="grey" disabled={act.isPending}>Decline<ChevronDown aria-hidden /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {DECLINE_REASONS.map((reason) => (
              <DropdownMenuItem key={reason} onSelect={() => act.mutate({ user: row.id, action: "decline", reason })}>{DECLINE_WORDS[reason]}</DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    </li>
  );
}

/** A weekly video, counted when it was added: the team's look comes after, and not counting it pulls their date back. */
function NewVideo({ row }: { row: OpsCreatorVideo }) {
  const act = useAct();
  return (
    <li className="grid gap-2 py-3 first:pt-0 last:pb-0 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center">
      <div className="grid min-w-0 gap-0.5">
        <p className="flex flex-wrap items-baseline gap-x-2 text-sm font-semibold text-dc-strong">
          <span className="min-w-0 wrap-anywhere">{row.name}</span>
          <span className="text-xs font-normal text-muted-foreground">{row.code} · {day(row.added_at)}</span>
        </p>
        <span className="flex flex-wrap items-center gap-x-2"><Sent label="Video" url={row.url} /><Owner author={row.author} check={row.author_check} /></span>
      </div>
      {row.rejected ? (
        <Pill tone="bad">Not counted</Pill>
      ) : (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button size="sm" variant="grey" disabled={act.isPending}>Don't count<ChevronDown aria-hidden /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            {VIDEO_REASONS.map((reason) => (
              <DropdownMenuItem key={reason} onSelect={() => act.mutate({ user: row.creator, action: "reject_video", video: row.id, reason })}>{DECLINE_WORDS[reason]}</DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </li>
  );
}

/** What their limits are doing now. */
function Limits({ row }: { row: OpsCreatorRow }) {
  if (row.status === "removed") return <Pill tone="bad">Removed</Pill>;
  if (row.status === "ended") return <Pill>Ended {row.active_until ? day(row.active_until) : ""}</Pill>;
  return <Pill tone="ok">Until {row.active_until ? day(row.active_until) : "?"}</Pill>;
}

function CreatorRow({ row }: { row: OpsCreatorRow }) {
  const act = useAct();
  const [sure, setSure] = useState(false);
  const cell = "px-2 py-2 text-right tabular-nums";
  return (
    <tr className="border-t border-input">
      <td className="max-w-48 py-2 pr-2 wrap-anywhere text-dc-strong">
        {row.name}
        {row.flags.length ? <span className="ml-1.5"><Pill tone="bad">{row.flags.join(", ")}</Pill></span> : null}
        {row.profiles.length ? <span className="block text-xs font-normal text-muted-foreground">{row.profiles.map(profileName).join(", ")}</span> : null}
      </td>
      <td className="px-2 py-2 font-medium">{row.code}</td>
      <td className="px-2 py-2 whitespace-nowrap"><Limits row={row} /></td>
      <td className={cell}>{count(row.views)}</td>
      <td className={cell}>{count(row.signups)}</td>
      <td className={cell}>{count(row.messaged)}</td>
      <td className={cell}>{count(row.makers)}</td>
      <td className={cell}>{money(row.ai_usd_30d)}</td>
      <td className="px-2 py-2 text-right whitespace-nowrap">{row.last_video_at ? day(row.last_video_at) : "None"}</td>
      <td className="py-2 pl-2 text-right whitespace-nowrap">
        {row.status === "removed" ? null : (
          <span className="inline-flex gap-1">
            <Button size="sm" variant="grey" disabled={act.isPending} onClick={() => act.mutate({ user: row.id, action: "extend", days: CREATORS.weekDays })}>+{CREATORS.weekDays} days</Button>
            {sure ? (
              <Button size="sm" variant="destructive" disabled={act.isPending} onClick={() => act.mutate({ user: row.id, action: "remove" })}>Sure? It stops their code</Button>
            ) : (
              <Button size="sm" variant="grey" onClick={() => setSure(true)}>Remove</Button>
            )}
          </span>
        )}
      </td>
    </tr>
  );
}

export function CreatorsTab() {
  const query = useQuery({ queryKey: opsKey("creators"), queryFn: () => api.ops.creators(), ...OPS_OPTIONS });
  const data = query.data;
  const s = data?.summary;
  return (
    <div className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-4">
      {s ? (
        <div className="grid grid-cols-2 gap-3 md:grid-cols-3 lg:grid-cols-6">
          <Stat label="Waiting for an answer" tone={s.pending ? "warn" : undefined}>{count(s.pending)}</Stat>
          <Stat label="Limits on now" sub={`${count(s.ended)} ended, ${count(s.removed)} removed`}>{count(s.active)}</Stat>
          <Stat label="Signed up" sub="30 days">{count(s.signups_30d)}</Stat>
          <Stat label="Made a bot" sub="30 days">{count(s.makers_30d)}</Stat>
          <Stat label="Their AI" sub="30 days, all of it">{money(s.ai_usd_30d)}</Stat>
          <Stat label="AI per new maker" sub="The number to watch">{s.usd_per_maker_30d === null ? "None yet" : money(s.usd_per_maker_30d)}</Stat>
        </div>
      ) : null}
      <Card title="Applications" query={query} figure={data ? <Figure value={count(data.pending.length)}>waiting</Figure> : null} note={`Is it a real video about camelBot? That's the whole question. No follower minimum. Approving starts ${CREATORS.weekDays} days of ${CREATOR_DAILY_CREDITS} extra credits a day for camel-builder and sends a DM.`}>
        {data?.pending.length ? (
          <ul className="divide-y divide-input">{data.pending.map((row) => <Application key={row.id} row={row} />)}</ul>
        ) : (
          <Empty>Nobody's waiting. Each new application emails the team.</Empty>
        )}
      </Card>
      <Card title="New videos" query={query} figure={data ? <Figure value={count(data.recent_videos.length)}>in 14 days</Figure> : null} note={`Each counts as soon as it's added and keeps limits on ${CREATORS.weekDays} days. Is it a new video about camelBot? Not counting one pulls their date back and DMs them why.`}>
        {data?.recent_videos.length ? (
          <ul className="divide-y divide-input">{data.recent_videos.map((row) => <NewVideo key={row.id} row={row} />)}</ul>
        ) : (
          <Empty>No new videos in 14 days.</Empty>
        )}
      </Card>
      <Card title="Creators" query={query} figure={data ? <Figure value={count(data.creators.length)}>in all</Figure> : null} note={`A video keeps limits on ${CREATORS.weekDays} days. Without a new one they end by themselves, and the next video turns them back on. Remove only for abuse.`}>
        {data?.creators.length ? (
          <>
            <div className="overflow-x-auto">
              <table className="w-full text-[13px]">
                <thead className="text-xs text-muted-foreground">
                  <tr>
                    <th scope="col" className="py-1 pr-2 text-left font-medium">Name</th>
                    <th scope="col" className="px-2 py-1 text-left font-medium">Code</th>
                    <th scope="col" className="px-2 py-1 text-left font-medium">Limits</th>
                    <th scope="col" className="px-2 py-1 text-right font-medium">Link views</th>
                    <th scope="col" className="px-2 py-1 text-right font-medium">Signed up</th>
                    <th scope="col" className="px-2 py-1 text-right font-medium">Messaged</th>
                    <th scope="col" className="px-2 py-1 text-right font-medium">Made a bot</th>
                    <th scope="col" className="px-2 py-1 text-right font-medium">AI, 30 days</th>
                    <th scope="col" className="px-2 py-1 text-right font-medium">Last video</th>
                    <th scope="col" className="py-1 pl-2"><span className="sr-only">Actions</span></th>
                  </tr>
                </thead>
                <tbody>{data.creators.map((row) => <CreatorRow key={row.id} row={row} />)}</tbody>
              </table>
            </div>
            {data.creators.some((row) => row.flags.includes("idle_friends")) ? <Hint>idle_friends: 5 or more sign-ups, most of whom never messaged camel-builder. A sign of alts, for a person to look at.</Hint> : null}
          </>
        ) : (
          <Empty>No creators yet.</Empty>
        )}
      </Card>
    </div>
  );
}
