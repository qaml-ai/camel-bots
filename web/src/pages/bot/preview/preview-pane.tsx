import { Hash, RotateCcw } from "lucide-react";
import { useEffect, useRef } from "react";
import type { Bot, Me } from "@/api";
import { useCheck } from "@/api/queries";
import { BotAvatar } from "@/components/bot-avatar";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { CAMEL_APP, type PreviewAuthor } from "./author";
import { DiscordMessage } from "./discord-message";
import { SlashInput } from "./slash-input";
import { usePreview } from "./use-preview";

/** "Try it": a Discord-style channel where you talk to the draft as yourself. Nothing reaches Discord. */
export function PreviewPane({ bot, me, author: given, onFix }: { bot: Bot; me: Me; author?: PreviewAuthor; onFix?: (text: string) => void }) {
  // Under its own Discord app, its messages come from that app's bot user.
  const author = given ?? (bot.app ? { name: bot.app.name, avatar: bot.app.avatarUrl ? { url: bot.app.avatarUrl } : { emoji: bot.avatarEmoji } } : CAMEL_APP);
  const preview = usePreview(bot.id, bot.name);
  const check = useCheck(bot.id);
  const commands = check.data?.manifest?.commands ?? [];
  const channel = `try-${bot.name.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    scroller.current?.scrollTo({ top: scroller.current.scrollHeight, behavior: "smooth" });
  }, [preview.entries]);

  return (
    <section aria-label="Try it" className="flex min-h-0 flex-1 flex-col bg-dc-bg text-dc-text">
      <div className="flex h-12 shrink-0 items-center gap-2 border-b px-4 shadow-[0_1px_0_rgba(0,0,0,0.04)]">
        <Hash className="size-5 text-dc-muted" aria-hidden />
        <h2 className="truncate font-semibold">{channel}</h2>
        <span className="hidden min-w-0 truncate border-l border-dc-muted/30 pl-2 text-xs text-dc-muted sm:inline">
          Talking to {bot.avatarEmoji} {bot.name} · only you see this, nothing is sent to Discord
        </span>
        <div className="flex-1" />
        <Tooltip>
          <TooltipTrigger asChild>
            <Button variant="ghost" size="sm" onClick={() => preview.reset()} className="gap-1.5 text-dc-muted hover:text-dc-text">
              <RotateCcw className="size-3.5" />
              <span className="hidden lg:inline">Reset test data</span>
              <span className="sr-only lg:hidden">Reset test data</span>
            </Button>
          </TooltipTrigger>
          <TooltipContent>Clear what the bot saved while you tried it</TooltipContent>
        </Tooltip>
      </div>
      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto" role="log" aria-label={`Messages in #${channel}`}>
        <div className="flex min-h-full flex-col justify-end py-4">
          <div className="px-4 pb-4">
            <BotAvatar emoji={bot.avatarEmoji} imageUrl={bot.app?.avatarUrl} size="lg" className="rounded-full" />
            <h3 className="mt-3 text-2xl font-bold">Welcome to #{channel}!</h3>
            <p className="mt-1 text-sm text-dc-muted">
              A private test channel for {bot.name}. In Discord its replies come from the <strong className="text-dc-text">{author.name}</strong> app.{" "}
              {commands.length ? (
                <>Type <strong className="text-dc-text">/</strong> to try a command; {bot.app ? <>in your server they're top-level, like <strong className="text-dc-text">/{commands[0].name}</strong></> : <>in your server it's <strong className="text-dc-text">/{bot.name} …</strong></>}</>
              ) : check.isPending ? "" : "Its commands show up here once the builder makes them."}
            </p>
          </div>
          {preview.entries.map((entry) => (
            <DiscordMessage key={entry.id} entry={entry} author={author} me={me} onClick={preview.click} onFix={onFix} />
          ))}
        </div>
      </div>
      <SlashInput commands={commands} channel={channel} botName={bot.name} onText={preview.sendText} onCommand={preview.sendCommand} />
    </section>
  );
}
