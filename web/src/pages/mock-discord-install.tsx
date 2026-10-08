import { useNavigate } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { mockInstall } from "@/api/mock";
import { GUILDS } from "@/api/mock/db";
import { Button } from "@/components/ui/button";
import { DiscordIcon } from "@/components/discord-icon";

/** Mock mode only: stands in for Discord's "Add app to server" page, then redirects back like Discord would. */
export function MockDiscordInstall({ botId, guildId }: { botId: string; guildId: string }) {
  const navigate = useNavigate();
  const guild = GUILDS.find((candidate) => candidate.id === guildId);
  return (
    <div className="grid min-h-dvh place-items-center bg-[#313338] p-4 text-[#dbdee1]">
      <div className="w-full max-w-sm rounded-lg bg-[#2b2d31] p-6 shadow-2xl">
        <div className="flex items-center gap-2 text-xs text-[#949ba4]">
          <DiscordIcon className="size-4" /> Discord (pretend, mock mode)
        </div>
        <h1 className="mt-4 text-lg font-semibold text-white">Add camel bots to {guild?.name ?? "your server"}?</h1>
        <ul className="mt-4 space-y-2 text-sm">
          {["Use slash commands", "Send messages", "Read messages in the channels you pick"].map((item) => (
            <li key={item} className="flex gap-2"><Check className="size-4 text-[#23a55a]" />{item}</li>
          ))}
        </ul>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" className="text-white hover:bg-white/10 hover:text-white" onClick={() => navigate({ to: "/bots/$botId", params: { botId }, search: { installError: "You cancelled on Discord" } })}>Cancel</Button>
          <Button
            className="bg-[#5865f2] text-white hover:bg-[#4752c4]"
            onClick={() => {
              mockInstall(guildId);
              void navigate({ to: "/bots/$botId", params: { botId }, search: { installed: "1", guildId } });
            }}
          >
            Authorize
          </Button>
        </div>
      </div>
    </div>
  );
}
