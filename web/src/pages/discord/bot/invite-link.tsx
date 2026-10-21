import type { Bot, DiscordApp } from "@/api";
import { CopyButton } from "@/components/discord/copy-button";

export function InviteLink({ bot, app }: { bot: Pick<Bot, "name" | "app">; app: DiscordApp | undefined }) {
  if (!bot.app || bot.app.status !== "ready" || app?.id !== bot.app.id || app.status !== "ready" || !app.installUrl) return null;
  return (
    <div className="grid gap-2 border-t px-4 py-3.5 text-sm">
      <b className="font-semibold text-dc-strong">Invite link</b>
      <p className="text-[13px] text-muted-foreground">Anyone with this link can add {bot.app.name} to a server they manage.</p>
      <div className="flex items-center gap-3">
        <a href={app.installUrl} target="_blank" rel="noreferrer" className="min-w-0 flex-1 break-all text-dc-link hover:underline">{app.installUrl}</a>
        <CopyButton text={app.installUrl} label="invite link" />
      </div>
    </div>
  );
}
