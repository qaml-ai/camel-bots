import { CornerUpRight, Eye } from "lucide-react";
import type { ReactNode } from "react";
import type { Me } from "@/api";
import { Markdown } from "@/components/markdown";
import { discordTime } from "@/lib/time";
import { ComponentsView, EmbedView, FilesView } from "./message-parts";
import { OutcomeError, OutcomeLogs } from "./outcome";
import type { PreviewAuthor } from "./author";
import type { PreviewEntry } from "./use-preview";

/** One message in the preview channel, laid out like Discord's. */

function Face({ who }: { who: { emoji?: string; name: string; avatarUrl?: string | null } }) {
  if (who.emoji) return <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-[#5865f2]/15 text-xl">{who.emoji}</span>;
  if (who.avatarUrl) return <img src={who.avatarUrl} alt="" className="size-10 shrink-0 rounded-full" />;
  return <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-[#5865f2] font-semibold text-white">{who.name.slice(0, 1).toUpperCase()}</span>;
}

export function DiscordMessage({ entry, author, me, onClick, onFix, face }: {
  entry: PreviewEntry;
  /** Who the bot's messages come from (the camel app, for now). */
  author: PreviewAuthor;
  /** The bot's picture, when the page draws its own (the Discord-style UI's camel mark). */
  face?: ReactNode;
  me: Me;
  onClick: (customId: string, label: string, values?: string[]) => void;
  onFix?: (text: string) => void;
}) {
  if (entry.author === "system") {
    return (
      <div className="flex items-center gap-3 px-4 py-1.5 text-xs text-dc-muted">
        <span className="h-px flex-1 bg-dc-muted/20" />
        {entry.message.content}
        <span className="h-px flex-1 bg-dc-muted/20" />
      </div>
    );
  }
  const isBot = entry.author === "bot";
  const message = entry.message;
  return (
    <article className="group px-4 py-1 hover:bg-dc-hover" aria-label={`${isBot ? author.name : me.name}${entry.pending ? " is thinking" : ""}`}>
      {isBot && entry.trigger ? (
        <div className="mb-1 ml-5 flex items-center gap-1 text-xs text-dc-muted">
          <CornerUpRight aria-hidden className="size-3.5 -scale-y-100" />
          <span className="font-medium text-dc-text/80">{me.name}</span> {entry.trigger}
        </div>
      ) : null}
      <div className="flex gap-4">
        {isBot && face ? face : <Face who={isBot ? { name: author.name, ...("emoji" in author.avatar ? { emoji: author.avatar.emoji } : { avatarUrl: author.avatar.url }) } : me} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="font-medium text-dc-text">{isBot ? author.name : me.name}</span>
            {isBot ? <span className="translate-y-[-1px] rounded-[3px] bg-[#5865f2] px-1 py-px text-[10px] leading-none font-semibold text-white">APP</span> : null}
            <time className="text-xs text-dc-muted">{discordTime(entry.at)}</time>
          </div>
          {entry.pending ? (
            <div className="flex items-center gap-1.5 py-1 text-sm text-dc-muted">
              <span className="flex gap-0.5" aria-hidden>
                {[0, 1, 2].map((index) => <span key={index} className="size-1.5 animate-bounce rounded-full bg-dc-muted" style={{ animationDelay: `${index * 120}ms` }} />)}
              </span>
              {author.name} is thinking…
            </div>
          ) : null}
          {entry.outcome && !entry.outcome.ok ? <OutcomeError outcome={entry.outcome} on={entry.failedOn ?? "that"} onFix={onFix} /> : null}
          {message.content ? <div className="text-[15px] leading-[1.375rem] break-words whitespace-pre-wrap text-dc-text [&_strong]:font-semibold"><Markdown text={message.content} /></div> : null}
          {message.embeds?.map((embed, index) => <EmbedView key={index} embed={embed} />)}
          {message.files?.length ? <FilesView files={message.files} /> : null}
          {message.components?.length ? <ComponentsView rows={message.components} onClick={onClick} /> : null}
          {entry.reactions?.length ? (
            <div className="mt-1 flex gap-1">
              {entry.reactions.map((emoji, index) => (
                <span key={index} className="inline-flex h-6 items-center gap-1 rounded-md border border-[#5865f2]/60 bg-[#5865f2]/15 px-1.5 text-sm">
                  {emoji} <span className="text-xs font-semibold text-dc-text">1</span>
                </span>
              ))}
            </div>
          ) : null}
          {message.ephemeral ? (
            <div className="mt-1 flex items-center gap-1 text-xs text-dc-muted">
              <Eye className="size-3.5" aria-hidden /> Only you can see this
            </div>
          ) : null}
          {entry.outcome?.ok ? <OutcomeLogs outcome={entry.outcome} /> : null}
        </div>
      </div>
    </article>
  );
}
