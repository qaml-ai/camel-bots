import { CornerUpLeft, CornerUpRight, Eye, Reply } from "lucide-react";
import type { ReactNode } from "react";
import type { Me } from "@/api";
import { Markdown } from "@/components/markdown";
import { discordTime } from "@/lib/time";
import { LayoutView } from "./layout-view";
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

/** Which code a run ran: the saved code (what would be published), or camel-builder's working draft. */
function CodeTag({ code }: { code: "saved" | "draft" }) {
  return (
    <span
      title={code === "draft" ? "camel-builder's working draft, not saved yet" : "The saved code: what publishing would put live"}
      className={code === "draft" ? "rounded-[3px] bg-dc-blurple-text/15 px-1 py-px text-[10px] font-semibold text-dc-blurple-text" : "text-[10px] text-dc-muted"}
    >
      {code === "draft" ? "DRAFT" : "saved code"}
    </span>
  );
}

/** Dollars as people read them: cents, or a fraction of one. */
export const dollars = (usd: number) => `$${usd >= 0.01 ? usd.toFixed(2) : usd.toFixed(4)}`;

/** What a run's AI cost, from the person's camel-builder budget. */
function CostTag({ usd }: { usd: number }) {
  return (
    <span title="AI this cost (ctx.ai, images, transcription), from your camel-builder budget" className="text-[10px] text-dc-muted tabular-nums">
      AI {dollars(usd)}
    </span>
  );
}

export function DiscordMessage({ entry, author, me, onClick, onFix, onReply, face }: {
  entry: PreviewEntry;
  /** Who the bot's messages come from (the camel app, for now). */
  author: PreviewAuthor;
  /** The bot's picture, when the page draws its own (the Discord-style UI's camel mark). */
  face?: ReactNode;
  me: Me;
  /** A component used: its custom id, its label, a select's values, and the message it's on. */
  onClick: (customId: string, label: string, values?: string[], messageId?: string, modal?: string) => void;
  onFix?: (text: string) => void;
  /** Reply to this (one of the bot's messages). */
  onReply?: (entry: PreviewEntry) => void;
}) {
  if (entry.author === "system") {
    return (
      <div className="flex items-center gap-3 px-4 py-1.5 text-xs text-dc-muted">
        <span className="h-px flex-1 bg-dc-muted/20" />
        {entry.message.content}
        {entry.code ? <CodeTag code={entry.code} /> : null}
        {entry.costUsd ? <CostTag usd={entry.costUsd} /> : null}
        <span className="h-px flex-1 bg-dc-muted/20" />
      </div>
    );
  }
  const isBot = entry.author === "bot";
  const message = entry.message;
  // What camel-builder sent or did shows as the builder's, not the person's; someone else's under their name.
  const asker = entry.byBuilder ? "camel-builder" : me.name;
  const speaker = entry.as ?? me.name;
  return (
    <article className="group relative px-4 py-1 hover:bg-dc-hover" aria-label={`${isBot ? author.name : speaker}${entry.pending ? " is thinking" : ""}`}>
      {isBot && onReply && entry.messageId && !entry.pending ? (
        <button
          type="button"
          aria-label={`Reply to ${author.name}`}
          onClick={() => onReply(entry)}
          className="absolute top-0 right-4 hidden -translate-y-1/2 items-center gap-1 rounded-md border border-input bg-dc-embed px-2 py-1 text-xs text-dc-muted shadow group-focus-within:flex group-hover:flex hover:text-dc-text focus-visible:flex"
        >
          <Reply aria-hidden className="size-3.5" /> Reply
        </button>
      ) : null}
      {entry.replyTo ? (
        <div className="mb-1 ml-5 flex items-center gap-1 text-xs text-dc-muted">
          <CornerUpLeft aria-hidden className="size-3.5 scale-x-[-1] -scale-y-100" />
          {entry.replyTo.author ? <span className="font-medium text-dc-text/80">{entry.replyTo.author === "bot" ? author.name : entry.replyTo.author}</span> : null}
          <span className="truncate">{entry.replyTo.text || "a message"}</span>
        </div>
      ) : null}
      {isBot && entry.trigger ? (
        <div className="mb-1 ml-5 flex items-center gap-1 text-xs text-dc-muted">
          <CornerUpRight aria-hidden className="size-3.5 -scale-y-100" />
          {entry.byBot ? null : <span className="font-medium text-dc-text/80">{asker}</span>} {entry.trigger}
        </div>
      ) : null}
      <div className="flex gap-4">
        {isBot && face ? face : <Face who={isBot ? { name: author.name, ...("emoji" in author.avatar ? { emoji: author.avatar.emoji } : { avatarUrl: author.avatar.url }) } : entry.as ? { name: entry.as } : me} />}
        <div className="min-w-0 flex-1">
          <div className="flex items-baseline gap-1.5">
            <span className="font-medium text-dc-text">{isBot ? author.name : speaker}</span>
            {isBot ? <span className="translate-y-[-1px] rounded-[3px] bg-[#5865f2] px-1 py-px text-[10px] leading-none font-semibold text-white">APP</span> : null}
            {!isBot && entry.byBuilder ? <span className="text-xs text-dc-muted">sent by camel-builder</span> : null}
            <time className="text-xs text-dc-muted">{discordTime(entry.at)}</time>
            {entry.channel ? <span className="text-xs text-dc-muted">in #{entry.channel}</span> : null}
            {entry.to ? <span className="text-xs font-medium text-dc-text/80" title="Where this goes on Discord: the test channel shows it here">→ {entry.to}</span> : null}
            {entry.code ? <CodeTag code={entry.code} /> : null}
            {entry.costUsd ? <CostTag usd={entry.costUsd} /> : null}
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
          {message.embeds?.map((embed, index) => <EmbedView key={index} embed={embed} files={message.files} />)}
          {message.layout?.length ? <LayoutView layout={message.layout} files={message.files} onClick={(customId, label, values, modal) => onClick(customId, label, values, entry.messageId, modal)} /> : null}
          {message.files?.length && !message.layout?.length ? <FilesView files={message.files} /> : null}
          {message.components?.length ? <ComponentsView rows={message.components} onClick={(customId, label, values, modal) => onClick(customId, label, values, entry.messageId, modal)} /> : null}
          {entry.reactions?.length ? (
            <div className="mt-1 flex gap-1">
              {entry.reactions.map((emoji, index) => (
                <span key={index} className="inline-flex h-6 items-center gap-1 rounded-md border border-[#5865f2]/60 bg-[#5865f2]/15 px-1.5 text-sm">
                  {emoji} <span className="text-xs font-semibold text-dc-text">1</span>
                </span>
              ))}
            </div>
          ) : null}
          {entry.warning ? <div className="mt-1 text-xs text-warning">Live: {entry.warning}</div> : null}
          {entry.blank ? (
            <div className="mt-1 text-xs text-dc-muted">The bot got this with no text or files: without Message Content, Discord blanks a message that doesn't mention it.</div>
          ) : null}
          {message.ephemeral ? (
            <div className="mt-1 flex items-center gap-1 text-xs text-dc-muted">
              <Eye className="size-3.5" aria-hidden /> Only you can see this
            </div>
          ) : null}
          {entry.streaming ? (
            <span className="mt-0.5 flex gap-0.5" role="status" aria-label={`${author.name} is still writing`}>
              {[0, 1, 2].map((index) => <span key={index} className="size-1.5 animate-bounce rounded-full bg-dc-muted" style={{ animationDelay: `${index * 120}ms` }} />)}
            </span>
          ) : null}
          {entry.outcome?.ok ? <OutcomeLogs outcome={entry.outcome} /> : null}
        </div>
      </div>
    </article>
  );
}
