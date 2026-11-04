import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { teamKeys, useRefreshTeams, useTeam, useTeams } from "@/api/team-queries";
import { errorText } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { TeamSection, teamCanManage } from "@/pages/teams";
import type { BotVisibility, TeamDetail } from "@/api/team-types";

export function BotTeamSharing({ bot }: { bot: Bot }) {
  const teams = useTeams(), team = useTeam(bot.teamId), refresh = useRefreshTeams();
  const audit = useQuery({ queryKey: teamKeys.audit(bot.id), queryFn: () => api.botAudit(bot.id) });
  const [destination, setDestination] = useState(bot.teamId ?? ""), [busy, setBusy] = useState(false);
  const canMove = !bot.teamId || team.data?.team.role === "owner";
  const move = async () => {
    setBusy(true); try { await api.moveBot(bot.id, destination || null); await refresh(); toast.success("Bot ownership updated"); } catch (error) { toast.error(errorText(error)); } finally { setBusy(false); }
  };
  return <div className="grid gap-4"><TeamSection title="Sharing">
    <p className="text-sm">{bot.teamId ? <>Owned by <Link to="/teams/$teamId" params={{ teamId: bot.teamId }} className="font-medium text-dc-link hover:underline">{team.data?.team.name ?? "your team"}</Link>. This team pays for the bot’s work.</> : "This is your personal bot. Your account pays for its work."}</p>
    {canMove ? <form className="flex flex-wrap items-end gap-2" onSubmit={event => { event.preventDefault(); void move(); }}><label className="grid min-w-44 flex-1 gap-1 text-sm">Move ownership<select className="h-9 rounded-md border border-input bg-background px-3" value={destination} onChange={event => setDestination(event.target.value)}><option value="">My personal account</option>{teams.data?.filter(item => teamCanManage(item.role)).map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><Button type="submit" variant="outline" disabled={busy || destination === (bot.teamId ?? "")}>{busy ? "Moving…" : "Move bot"}</Button></form> : <p className="text-xs text-muted-foreground">A team owner can move this bot to another account.</p>}
    {bot.teamId && team.data && teamCanManage(team.data.team.role) ? <Visibility bot={bot} team={team.data} /> : null}
  </TeamSection>
  <TeamSection title="Who changed what">{audit.isPending ? <p aria-busy="true">Loading activity…</p> : audit.isError ? <p role="alert">{errorText(audit.error)}</p> : audit.data.length ? <ol className="divide-y divide-input">{audit.data.map(row => <li key={row.id} className="py-2 text-sm"><span className="font-medium">{row.actorName ?? row.actor ?? "System"}</span> · {row.action.replaceAll("_", " ")}<span className="block text-xs text-muted-foreground">{new Date(row.createdAt).toLocaleString()}</span>{row.detail && typeof row.detail === "object" && "snapshot" in row.detail ? <span className="block break-all text-xs text-muted-foreground">Snapshot: {String(row.detail.snapshot)}</span> : null}</li>)}</ol> : <p className="text-sm text-muted-foreground">No shared changes recorded yet.</p>}</TeamSection></div>;
}

function Visibility({ bot, team }: { bot: Bot; team: TeamDetail }) {
  const query = useQuery({ queryKey: teamKeys.visibility(bot.id), queryFn: () => api.botVisibility(bot.id) });
  return query.data ? <VisibilityForm key={`${query.data.visibility}:${query.data.memberIds.join(",")}`} bot={bot} team={team} initial={query.data} /> : query.isError ? <p role="alert">{errorText(query.error)}</p> : <p aria-busy="true">Loading visibility…</p>;
}

function VisibilityForm({ bot, team, initial }: { bot: Bot; team: TeamDetail; initial: BotVisibility }) {
  const [value, setValue] = useState(initial), [busy, setBusy] = useState(false), refresh = useRefreshTeams();
  return <form className="grid gap-3 border-t border-input pt-3" onSubmit={event => { event.preventDefault(); setBusy(true); void api.setBotVisibility(bot.id, value).then(async () => { await refresh(); toast.success("Bot visibility updated"); }).catch(error => toast.error(errorText(error))).finally(() => setBusy(false)); }}>
    <fieldset className="grid gap-2"><legend className="mb-2 text-sm font-medium">Who can see and work on this bot?</legend>{(["team", "restricted"] as const).map(mode => <label key={mode} className="flex items-center gap-2 text-sm"><input type="radio" name={`visibility-${bot.id}`} value={mode} checked={value.visibility === mode} onChange={() => setValue(current => ({ ...current, visibility: mode }))} />{mode === "team" ? "All team members" : "Selected members"}</label>)}</fieldset>
    {value.visibility === "restricted" ? <fieldset className="grid gap-2"><legend className="mb-2 text-xs text-muted-foreground">Owners and admins always have access.</legend>{team.members.filter(person => person.role === "member").map(person => <label key={person.userId} className="flex items-center gap-2 text-sm"><input type="checkbox" checked={value.memberIds.includes(person.userId)} onChange={event => setValue(current => ({ ...current, memberIds: event.target.checked ? [...current.memberIds, person.userId] : current.memberIds.filter(id => id !== person.userId) }))} />{person.name}</label>)}</fieldset> : null}
    <Button className="w-fit" type="submit" variant="outline" disabled={busy}>Save visibility</Button>
  </form>;
}
