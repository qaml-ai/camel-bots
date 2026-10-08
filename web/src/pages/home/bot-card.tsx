import { Link } from "@tanstack/react-router";
import type { Bot } from "@/api";
import { BotAvatar } from "@/components/bot-avatar";
import { StatusPill } from "@/components/status-pill";
import { ago } from "@/lib/time";

export function BotCard({ bot }: { bot: Bot }) {
  const activity = bot.lastActivityAt ? `Used ${ago(bot.lastActivityAt)}` : `Edited ${ago(bot.updatedAt)}`;
  return (
    <Link
      to="/bots/$botId"
      params={{ botId: bot.id }}
      className="group flex h-full flex-col rounded-2xl border bg-card p-5 shadow-sm transition-all hover:-translate-y-0.5 hover:border-foreground/15 hover:shadow-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      <div className="flex items-start gap-3">
        <BotAvatar emoji={bot.avatarEmoji} imageUrl={bot.app?.avatarUrl} />
        <div className="min-w-0 flex-1">
          <h3 className="truncate font-semibold">{bot.name}</h3>
          <StatusPill bot={bot} className="mt-1" />
        </div>
      </div>
      <p className="mt-4 line-clamp-2 text-sm text-muted-foreground">{bot.description}</p>
      <p className="mt-auto pt-4 text-xs text-muted-foreground">{activity}</p>
    </Link>
  );
}
