import { ExternalLink } from "lucide-react";
import type { Bot, Channel, Guild } from "@/api";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";

export function Success({ bot, guild, channel, onClose, onDashboard }: { bot: Bot; guild: Guild; channel: Channel; onClose: () => void; onDashboard: () => void }) {
  return (
    <div className="py-4 text-center">
      <div aria-hidden className="mx-auto text-6xl motion-safe:animate-in motion-safe:zoom-in-50 motion-safe:duration-500">🎉</div>
      <DialogTitle className="mt-4 text-2xl">
        {bot.avatarEmoji} {bot.name} is live in #{channel.name}
      </DialogTitle>
      <DialogDescription className="mt-2">On {guild.name}. Go say hi — type / in that channel to use its commands.</DialogDescription>
      <div className="mt-6 grid gap-2">
        <Button asChild size="lg" className="gap-2 bg-[#5865f2] text-white hover:bg-[#4752c4]">
          <a href={`https://discord.com/channels/${guild.id}/${channel.id}`} target="_blank" rel="noreferrer">
            Open in Discord
            <ExternalLink />
          </a>
        </Button>
        <Button size="lg" variant="outline" onClick={onClose}>Back to builder</Button>
        <Button variant="link" className="text-muted-foreground" onClick={onDashboard}>See its activity</Button>
      </div>
    </div>
  );
}
