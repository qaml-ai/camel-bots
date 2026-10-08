import { Link } from "@tanstack/react-router";
import { ArrowLeft, Check, Code2, History, MoreHorizontal, Settings, Upload } from "lucide-react";
import type { Bot } from "@/api";
import { useCheck } from "@/api/queries";
import { BotAvatar } from "@/components/bot-avatar";
import { DiscordIcon } from "@/components/discord-icon";
import { StatusPill } from "@/components/status-pill";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { usePending, useRelease } from "./use-publish";

export type Panel = "code" | "versions" | "settings";
export type Tab = "build" | "dashboard";

const tabs: Array<{ id: Tab; label: string }> = [
  { id: "build", label: "Build" },
  { id: "dashboard", label: "Dashboard" },
];

export function TopBar({ bot, tab, onTab, onAdd, onPanel }: { bot: Bot; tab: Tab; onTab: (tab: Tab) => void; onAdd: () => void; onPanel: (panel: Panel) => void }) {
  const inDiscord = bot.bindings.length > 0 && bot.releasedVersion !== null;
  const pending = usePending(bot);
  const commands = useCheck(bot.id).data?.manifest?.commands?.length ?? 0;
  const release = useRelease(bot);

  let primary;
  if (!inDiscord) {
    const ready = commands > 0 || bot.releasedVersion !== null;
    const button = (
      <Button onClick={onAdd} disabled={!ready} className="gap-2 bg-brand text-brand-foreground shadow-sm shadow-brand/30 hover:bg-brand/90">
        <DiscordIcon className="size-4" />
        <span className="hidden sm:inline">Add to Discord</span>
        <span className="sm:hidden">Add</span>
      </Button>
    );
    primary = ready ? button : (
      <Tooltip>
        <TooltipTrigger asChild><span tabIndex={0} className="rounded-md">{button}</span></TooltipTrigger>
        <TooltipContent>Ready to add once the builder gives it a command</TooltipContent>
      </Tooltip>
    );
  } else if (pending === null || pending > 0) {
    primary = (
      <Button onClick={() => release.mutate({})} disabled={release.isPending} className="gap-2 bg-brand text-brand-foreground hover:bg-brand/90">
        <Upload className="size-4" />
        <span className="hidden sm:inline">Publish changes</span>
        <span className="sm:hidden">Publish</span>
        {pending ? <span className="rounded-full bg-brand-foreground/20 px-1.5 text-xs tabular-nums" aria-label={`${pending} unpublished ${pending === 1 ? "change" : "changes"}`}>{pending}</span> : null}
      </Button>
    );
  } else {
    primary = (
      <Button variant="outline" disabled className="gap-2">
        <Check className="size-4 text-success" />
        <span className="hidden sm:inline">Up to date</span>
      </Button>
    );
  }

  return (
    <header className="sticky top-0 z-30 border-b bg-background/85 backdrop-blur">
      <div className="flex h-14 items-center gap-2 px-3 sm:gap-3 sm:px-4">
        <Button asChild variant="ghost" size="icon" className="shrink-0">
          <Link to="/" aria-label="Your bots"><ArrowLeft /></Link>
        </Button>
        <BotAvatar emoji={bot.avatarEmoji} size="sm" />
        <div className="flex min-w-0 items-center gap-2">
          <h1 className="truncate font-semibold">{bot.name}</h1>
          <StatusPill bot={bot} className="hidden md:inline-flex" />
        </div>
        {inDiscord ? (
          <nav aria-label="Bot sections" className="ml-2 hidden rounded-lg bg-muted p-0.5 md:flex">
            {tabs.map((item) => (
              <button
                key={item.id}
                type="button"
                aria-current={tab === item.id ? "page" : undefined}
                onClick={() => onTab(item.id)}
                className={cn("rounded-md px-3 py-1 text-sm font-medium text-muted-foreground transition-colors hover:text-foreground", tab === item.id && "bg-background text-foreground shadow-sm")}
              >
                {item.label}
              </button>
            ))}
          </nav>
        ) : null}
        <div className="flex-1" />
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" aria-label="More"><MoreHorizontal /></Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-44">
            <DropdownMenuItem onSelect={() => onPanel("code")}><Code2 />Code</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onPanel("versions")}><History />Versions</DropdownMenuItem>
            <DropdownMenuItem onSelect={() => onPanel("settings")}><Settings />Settings</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        {primary}
      </div>
      {inDiscord ? (
        <nav aria-label="Bot sections" className="flex gap-1 border-t px-3 py-1.5 md:hidden">
          {tabs.map((item) => (
            <button
              key={item.id}
              type="button"
              aria-current={tab === item.id ? "page" : undefined}
              onClick={() => onTab(item.id)}
              className={cn("flex-1 rounded-md py-1 text-sm font-medium text-muted-foreground", tab === item.id && "bg-muted text-foreground")}
            >
              {item.label}
            </button>
          ))}
        </nav>
      ) : null}
    </header>
  );
}
