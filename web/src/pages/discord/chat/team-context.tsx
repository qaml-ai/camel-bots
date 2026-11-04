import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api, type Bot } from "@/api";
import { useTeams } from "@/api/team-queries";

/** Shows only the bot's payer and requester. No other member's private front-agent messages are fetched. */
export function TeamContext({ bot }: { bot: Bot | null }) {
  const teams = useTeams();
  const work = useQuery({ queryKey: ["bots", bot?.id, "authoring"], queryFn: () => api.botAuthoring(bot!.id), enabled: !!bot?.teamId, refetchInterval: 5_000 });
  if (!bot?.teamId) return null;
  const name = teams.data?.find(team => team.id === bot.teamId)?.name ?? "Team";
  return <div role="status" className="border-b border-input bg-muted/30 px-4 py-2 text-xs text-muted-foreground">
    <Link to="/teams/$teamId" params={{ teamId: bot.teamId }} className="font-medium text-dc-link hover:underline">{name}</Link> owns {bot.name} and pays for its work. Your chat here is private; requests sent to the bot join its shared project discussion.
    {work.data?.state === "running" ? <span className="mt-1 block font-medium text-dc-text">Working on {work.data.requesterName ?? "a team member"}’s request.</span> : null}
  </div>;
}
