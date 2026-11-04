import { Link } from "@tanstack/react-router";
import { Check, Users, UserRound } from "lucide-react";
import { selectTeam, useSelectedTeam, useTeams } from "@/api/team-queries";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

/** Personal chat stays private when the navigation filter changes to a team. */
export function TeamSwitcher() {
  const teams = useTeams(), selected = useSelectedTeam();
  const current = teams.data?.find(team => team.id === selected);
  return <DropdownMenu>
    <DropdownMenuTrigger aria-label={`Switch account: ${current?.name ?? "Personal"}`} className="grid size-11 shrink-0 place-items-center rounded-xl bg-muted text-dc-text focus-visible:outline-2 focus-visible:outline-ring">
      {current ? <Users aria-hidden className="size-5" /> : <UserRound aria-hidden className="size-5" />}
    </DropdownMenuTrigger>
    <DropdownMenuContent side="right" align="start" className="max-w-[calc(100vw-96px)] min-w-52">
      <DropdownMenuLabel>Account</DropdownMenuLabel>
      <DropdownMenuItem onSelect={() => selectTeam(null)}>Personal {!current ? <Check className="ml-auto" /> : null}</DropdownMenuItem>
      {teams.data?.map(team => <DropdownMenuItem key={team.id} onSelect={() => selectTeam(team.id)}>{team.name}{team.id === current?.id ? <Check className="ml-auto" /> : null}</DropdownMenuItem>)}
      {teams.isError ? <DropdownMenuItem onSelect={() => void teams.refetch()}>Teams could not load. Try again</DropdownMenuItem> : null}
      <DropdownMenuSeparator />
      <DropdownMenuItem asChild><Link to="/teams">Manage teams</Link></DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
}
