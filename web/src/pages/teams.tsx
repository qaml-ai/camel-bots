import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useState, type FormEvent, type ReactNode } from "react";
import { toast } from "sonner";
import { api, type Me } from "@/api";
import type { TeamDetail, TeamRole } from "@/api/team-types";
import { selectTeam, useRefreshTeams, useTeam, useTeamCredits, useTeams } from "@/api/team-queries";
import { errorText } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { teamCanEditMember } from "@/lib/team-permissions";

const control = "h-9 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-2 focus-visible:outline-ring";
export const teamCanManage = (role: TeamRole) => role === "owner" || role === "admin";
export function TeamSection({ title, children }: { title: string; children: ReactNode }) {
  return <section className="grid gap-3 rounded-lg border border-input p-4"><h2 className="text-lg font-semibold text-dc-strong">{title}</h2>{children}</section>;
}
function Frame({ title, children }: { title: string; children: ReactNode }) {
  return <main className="mx-auto grid max-w-[800px] gap-5 px-4 py-6 sm:px-6"><header><h1 className="text-2xl font-semibold text-dc-strong">{title}</h1></header>{children}</main>;
}

export function TeamsPage() {
  const teams = useTeams(), refresh = useRefreshTeams(), navigate = useNavigate();
  const [name, setName] = useState("");
  const create = useMutation({ mutationFn: () => api.createTeam(name.trim()), onError: error => toast.error(errorText(error)), onSuccess: async team => { await refresh(); selectTeam(team.id); void navigate({ to: "/teams/$teamId", params: { teamId: team.id } }); } });
  return <Frame title="Teams">
    <p className="text-sm text-muted-foreground">Share bots and a credit balance with your team. Your personal account and builder chat stay yours.</p>
    {teams.isPending ? <p aria-busy="true">Loading teams…</p> : teams.isError ? <p role="alert">{errorText(teams.error)} <button className="underline" onClick={() => void teams.refetch()}>Try again</button></p> : teams.data.length ?
      <ul className="divide-y divide-input rounded-lg border border-input">{teams.data.map(team => <li key={team.id} className="flex items-center justify-between gap-3 p-4"><Link className="font-semibold text-dc-link hover:underline" to="/teams/$teamId" params={{ teamId: team.id }}>{team.name}</Link><span className="text-sm capitalize text-muted-foreground">{team.role}</span></li>)}</ul> : <p>You have not joined a team yet.</p>}
    <TeamSection title="Create a team"><form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); create.mutate(); }}><label className="grid min-w-48 flex-1 gap-1 text-sm">Team name<Input value={name} onChange={event => setName(event.target.value)} required maxLength={100} placeholder="Your team" /></label><Button className="self-end" type="submit" disabled={!name.trim() || create.isPending}>{create.isPending ? "Creating…" : "Create team"}</Button></form></TeamSection>
  </Frame>;
}

export function TeamPage({ id, me }: { id: string; me: Me }) {
  const query = useTeam(id), refresh = useRefreshTeams(), navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const run = async (action: () => Promise<unknown>) => {
    setBusy(true); try { await action(); await refresh(); } catch (error) { toast.error(errorText(error)); } finally { setBusy(false); }
  };
  if (query.isPending) return <Frame title="Team"><p aria-busy="true">Loading team…</p></Frame>;
  if (query.isError || !query.data) return <Frame title="Team"><p role="alert">{errorText(query.error)}</p><Link to="/teams">Back to teams</Link></Frame>;
  const detail = query.data, managing = teamCanManage(detail.team.role);
  return <Frame title={detail.team.name}>
    <div className="flex flex-wrap items-center gap-3"><Link to="/teams" className="text-sm text-dc-link hover:underline">All teams</Link><Button variant="outline" size="sm" onClick={() => { selectTeam(id); void navigate({ to: "/" }); }}>Use this team</Button><span className="text-sm capitalize text-muted-foreground">{detail.team.role}</span></div>
    <p className="text-sm text-muted-foreground">Members share each bot’s project discussion and draft. Personal builder conversations are private. Members can edit, save, test and spend team credits; owners and admins can publish and manage settings.</p>
    {managing ? <TeamName detail={detail} busy={busy} run={run} /> : null}
    <TeamBalance id={id} />
    <TeamSection title="Members"><ul className="divide-y divide-input">{detail.members.map(person => {
      const editable = teamCanEditMember(detail.team.role, person.role, person.userId === me.id);
      return <li key={person.userId} className="flex flex-wrap items-center gap-3 py-3"><div className="min-w-40 flex-1"><p className="font-medium">{person.name}{person.userId === me.id ? " (you)" : ""}</p><p className="text-xs text-muted-foreground">Discord {person.userId}</p></div>
        {editable ? <select aria-label={`Role for ${person.name}`} className={control} disabled={busy} value={person.role} onChange={event => void run(() => api.updateTeamMember(id, person.userId, event.target.value as TeamRole))}>{detail.team.role === "owner" ? <option value="owner">Owner</option> : null}<option value="admin">Admin</option><option value="member">Member</option></select> : <span className="text-sm capitalize">{person.role}</span>}
        {editable || person.userId === me.id ? <Button variant="outline" size="sm" disabled={busy} onClick={() => void run(async () => { await api.removeTeamMember(id, person.userId); if (person.userId === me.id) { selectTeam(null); void navigate({ to: "/teams" }); } })}>{person.userId === me.id ? "Leave team" : "Remove"}</Button> : null}
      </li>;
    })}</ul></TeamSection>
    {managing ? <TeamInvites detail={detail} busy={busy} run={run} /> : null}
    <TeamSection title="Bots"><p className="text-sm text-muted-foreground">Move an existing bot here from its page’s Sharing section.</p>{detail.bots.length ? <ul className="grid gap-2">{detail.bots.map(bot => <li key={bot.id}><Link to="/bots/$botId" params={{ botId: bot.id }} className="text-dc-link hover:underline">{bot.name}</Link><span className="ml-2 text-xs text-muted-foreground">{bot.visibility === "team" ? "All members" : "Selected members"}</span></li>)}</ul> : <p className="text-sm">No bots yet.</p>}</TeamSection>
  </Frame>;
}

function TeamName({ detail, busy, run }: { detail: TeamDetail; busy: boolean; run: (action: () => Promise<unknown>) => Promise<void> }) {
  const [name, setName] = useState(detail.team.name);
  return <TeamSection title="Team settings"><form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); void run(() => api.updateTeam(detail.team.id, name.trim())); }}><label className="grid min-w-48 flex-1 gap-1 text-sm">Team name<Input value={name} maxLength={100} onChange={event => setName(event.target.value)} required /></label><Button type="submit" variant="outline" className="self-end" disabled={busy || !name.trim() || name.trim() === detail.team.name}>Save name</Button></form></TeamSection>;
}

function TeamInvites({ detail, busy, run }: { detail: TeamDetail; busy: boolean; run: (action: () => Promise<unknown>) => Promise<void> }) {
  const [userId, setUserId] = useState(""), [role, setRole] = useState<"member" | "admin">("member"), [link, setLink] = useState("");
  const invite = (event: FormEvent) => {
    event.preventDefault(); void run(async () => { const result = await api.inviteTeam(detail.team.id, { role, ...(userId.trim() ? { userId: userId.trim() } : {}) }); setLink(`${window.location.origin}/team-invites/${encodeURIComponent(result.token)}`); });
  };
  return <TeamSection title="Invite people"><p className="text-sm text-muted-foreground">Enter a Discord user ID for a personal invitation, or leave it blank to create a link. Share the link yourself. Links expire after seven days and can be accepted once.</p><form className="flex flex-wrap gap-2" onSubmit={invite}><label className="grid min-w-48 flex-1 gap-1 text-sm">Discord user ID (optional)<Input inputMode="numeric" pattern="[0-9]{15,21}" value={userId} onChange={event => setUserId(event.target.value)} placeholder="Leave blank for a link" /></label><label className="grid gap-1 text-sm">Role<select className={control} value={role} onChange={event => setRole(event.target.value as "member" | "admin")}><option value="member">Member</option><option value="admin">Admin</option></select></label><Button type="submit" disabled={busy} className="self-end">Create invitation</Button></form>
    {link ? <div role="status" className="grid gap-2 rounded-md bg-muted p-3"><label className="grid gap-1 text-sm">Invitation link<Input value={link} readOnly onFocus={event => event.target.select()} /></label><Button size="sm" variant="outline" className="w-fit" onClick={() => { void navigator.clipboard.writeText(link).then(() => toast.success("Invitation link copied"), () => toast.error("Select the link and copy it.")); }}>Copy invitation link</Button></div> : null}
    {detail.invites.length ? <ul className="divide-y divide-input">{detail.invites.map(invite => <li key={invite.id} className="flex flex-wrap items-center gap-3 py-2 text-sm"><span className="flex-1">{invite.userId ? `Discord ${invite.userId}` : "Invitation link"} · {invite.role}<span className="block text-xs text-muted-foreground">Expires {new Date(invite.expiresAt).toLocaleString()}</span></span><Button variant="outline" size="sm" disabled={busy} onClick={() => void run(() => api.revokeTeamInvitation(detail.team.id, invite.id))}>Revoke</Button></li>)}</ul> : null}
  </TeamSection>;
}

function TeamBalance({ id }: { id: string }) {
  const query = useTeamCredits(id), refresh = useRefreshTeams();
  const [amount, setAmount] = useState(""), [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const transfer = useMutation({ mutationFn: () => api.transferTeamCredits(id, Number(amount), requestId), onError: error => toast.error(errorText(error)), onSuccess: async () => { setAmount(""); setRequestId(crypto.randomUUID()); await refresh(); toast.success("Credits transferred to the team"); } });
  return <TeamSection title="Team credits">{query.isPending ? <p aria-busy="true">Loading balance…</p> : query.isError ? <p role="alert">{errorText(query.error)}</p> : <>
    <p><strong className="text-3xl tabular-nums">{query.data.balance.toLocaleString()}</strong> credits{query.data.held > 0 ? <span className="ml-2 text-sm text-muted-foreground">{query.data.held.toLocaleString()} held for work in progress</span> : null}</p>
    <p className="text-sm text-muted-foreground">Transfer credits from your personal balance to fund this team. Purchases stay in your personal account. The team gets no daily builder allowance; each bot keeps its own daily free pool.</p>
    <form className="flex flex-wrap gap-2" onSubmit={event => { event.preventDefault(); transfer.mutate(); }}><label className="grid flex-1 gap-1 text-sm">Credits to transfer<Input type="number" min="1" step="1" max={query.data.transferableCredits} value={amount} onChange={event => { setAmount(event.target.value); setRequestId(crypto.randomUUID()); }} required /></label><Button className="self-end" type="submit" disabled={transfer.isPending || !Number.isSafeInteger(Number(amount)) || Number(amount) <= 0}>{transfer.isPending ? "Transferring…" : "Transfer to team"}</Button></form>
    {query.data.transferableCredits !== undefined ? <p className="text-xs text-muted-foreground">{query.data.transferableCredits.toLocaleString()} personal credits available to transfer.</p> : null}
    {query.data.lots.map((lot, i) => <p key={i} className="text-sm text-muted-foreground">{lot.credits.toLocaleString()} credits{lot.expiresAt ? ` expire ${new Date(lot.expiresAt).toLocaleString()}` : " do not expire"}</p>)}
    {query.data.history.length ? <ul aria-label="Team credit history" className="divide-y divide-input">{query.data.history.map(row => <li key={row.id} className="flex justify-between gap-3 py-2 text-sm"><span>{row.label ?? "Credit adjustment"}<span className="block text-xs text-muted-foreground">{new Date(row.at).toLocaleString()}</span></span><span className="tabular-nums">{row.credits > 0 ? "+" : ""}{row.credits.toLocaleString()}</span></li>)}</ul> : null}
  </>}</TeamSection>;
}

export function TeamInvitePage({ token }: { token: string }) {
  const query = useQuery({ queryKey: ["team-invite", token], queryFn: () => api.teamInvitation(token), retry: false });
  const refresh = useRefreshTeams(), navigate = useNavigate();
  const accept = useMutation({ mutationFn: () => api.acceptTeamInvitation(token), onError: error => toast.error(errorText(error)), onSuccess: async team => { await refresh(); selectTeam(team.id); void navigate({ to: "/teams/$teamId", params: { teamId: team.id }, replace: true }); } });
  return <Frame title="Team invitation">{query.isPending ? <p aria-busy="true">Loading invitation…</p> : query.isError ? <p role="alert">{errorText(query.error)}</p> : <TeamSection title={`Join ${query.data.teamName}`}><p>You will join as {query.data.role === "admin" ? "an admin" : "a member"}. Team members can see shared bot discussions and drafts. Your personal builder chat stays private.</p><p className="text-sm text-muted-foreground">Team bot work spends the team’s credits. Accepting does not transfer your personal credits. Expires {new Date(query.data.expiresAt).toLocaleString()}.</p><Button className="w-fit" disabled={accept.isPending} onClick={() => accept.mutate()}>{accept.isPending ? "Joining…" : "Accept invitation"}</Button></TeamSection>}<Link to="/teams" className="text-dc-link hover:underline">Back to teams</Link></Frame>;
}
