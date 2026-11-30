import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { costInCredits } from "@/lib/credits";
import { CornerUpLeft, CornerUpRight, Eye, Pencil, Reply, SmilePlus, Trash2 } from "lucide-react";
import type { ReactNode } from "react";
import type { Me } from "@/api";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Tip } from "@/components/ui/tooltip";
import { discordTime, fullTime } from "@/lib/time";
import { DiscordMarkdown } from "./discord-text";
import { LayoutView } from "./layout-view";
import { ComponentsView, EmbedView, FilesView } from "./message-parts";
import { OutcomeError, OutcomeLogs, OutcomeRefused } from "./outcome";
import type { PreviewAuthor } from "./author";
import type { PreviewEntry } from "./use-preview";

import {T, useI18n} from "@/i18n";

/** One message in the preview channel, laid out like Discord's. */

function Face({ who }: { who: { emoji?: string; name: string; avatarUrl?: string | null } }) {
  const { t } = useI18n();
  if (who.emoji) return <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-[#5865f2]/15 text-xl">{who.emoji}</span>;
  if (who.avatarUrl) return <img src={who.avatarUrl} alt={t("")} className="size-10 shrink-0 rounded-full" />;
  return <span aria-hidden className="grid size-10 shrink-0 place-items-center rounded-full bg-[#5865f2] font-semibold text-white">{who.name.slice(0, 1).toUpperCase()}</span>;
}

/** Which code a run ran: the saved code (what would be published), or camel-builder's working draft. */
function CodeTag({ code }: { code: "saved" | "draft" }) {
  const { t: translateMessage } = useMessageTranslation();
  return (
    <Tip lazy aloud text={code === "draft" ? translateMessage("camel-builder's working draft, not saved yet") : translateMessage("The saved code: what publishing would put live")}>
      <span className={code === "draft" ? "rounded-[3px] bg-dc-blurple-text/15 px-1 py-px text-[10px] font-semibold text-dc-blurple-text" : "text-[10px] text-dc-muted"}>
        {code === "draft" ? translateMessage("DRAFT") : translateMessage("saved code")}
      </span>
    </Tip>
  );
}

/** Credits charged to the person's camel-builder budget for this run. */
function CostTag({ usd }: { usd: number }) {
  const { t, locale } = useI18n();
  return (
    <Tip lazy aloud text={t("AI this cost (ctx.ai, images, transcription), from your camel-builder budget")}>
      <span className="text-[10px] text-dc-muted tabular-nums">
         <T source={"AI"} /> {costInCredits(usd, locale)}
      </span>
    </Tip>
  );
}

/** The reactions offered on a message's hover, as Discord's quick ones. */
const QUICK_REACTIONS = ["👍", "✅", "❤️", "😂", "🎉", "👀"];

const tool = "inline-flex items-center gap-1 rounded px-1.5 py-1 text-xs text-dc-muted hover:bg-white/5 hover:text-dc-text focus-visible:outline-2 focus-visible:outline-ring";

export function DiscordMessage({ entry, author, me, onClick, onFix, onReply, onReact, onEdit, onDelete, face }: {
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
  /** React to this message (or take a reaction off), as whoever is picked: the bot's reaction handler hears it. */
  onReact?: (entry: PreviewEntry, emoji: string, action: "add" | "remove") => void;
  /** Edit or delete this message of someone's, as them: the bot's messageEdited and messageDeleted handlers hear it. */
  onEdit?: (entry: PreviewEntry) => void;
  onDelete?: (entry: PreviewEntry) => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t, locale } = useI18n();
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
  const name = isBot ? author.name : speaker;
  // What can be done to a message shown here (on hover): reply to the bot's; react to any; edit or delete someone's.
  const shown = !!entry.messageId && !entry.pending && !entry.streaming && !message.ephemeral;
  const reply = isBot && onReply && shown;
  const react = onReact && shown;
  const own = !isBot && shown && (onEdit || onDelete);
  return (
    <article className="group relative px-4 py-1 hover:bg-dc-hover" aria-label={entry.pending ? translateText("{name} is thinking", { name }) : name}>
      {reply || react || own ? (
        <div
          role="toolbar"
          aria-label={translateMessage("{value1}'s message", { value1: name })}
          className="absolute top-0 right-4 z-10 hidden -translate-y-1/2 items-center gap-0.5 rounded-md border border-input bg-dc-embed p-0.5 shadow group-focus-within:flex group-hover:flex has-[[data-state=open]]:flex"
        >
          {react ? (
            <DropdownMenu>
              <DropdownMenuTrigger aria-label={translateMessage("React to {value1}'s message", { value1: name })} className={tool}>
                <SmilePlus aria-hidden className="size-3.5" />  <T source={"React"} /></DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="flex min-w-0 gap-0.5 p-1">
                {QUICK_REACTIONS.map((emoji) => (
                  <DropdownMenuItem key={emoji} aria-label={translateMessage("React {value1}", { value1: emoji })} onSelect={() => onReact(entry, emoji, "add")} className="px-1.5 text-lg">
                    {emoji}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {reply ? (
            <button type="button" aria-label={translateMessage("Reply to {value1}", { value1: author.name })} onClick={() => onReply(entry)} className={tool}>
              <Reply aria-hidden className="size-3.5" />  <T source={"Reply"} /></button>
          ) : null}
          {own && onEdit ? (
            <button type="button" aria-label={translateMessage("Edit {value1}'s message", { value1: name })} onClick={() => onEdit(entry)} className={tool}>
              <Pencil aria-hidden className="size-3.5" />  <T source={"Edit"} /></button>
          ) : null}
          {own && onDelete ? (
            <button type="button" aria-label={translateMessage("Delete {value1}'s message", { value1: name })} onClick={() => onDelete(entry)} className={tool}>
              <Trash2 aria-hidden className="size-3.5" />  <T source={"Delete"} /></button>
          ) : null}
        </div>
      ) : null}
      {entry.replyTo ? (
        <div className="mb-1 ml-5 flex items-center gap-1 text-xs text-dc-muted">
          <CornerUpLeft aria-hidden className="size-3.5 scale-x-[-1] -scale-y-100" />
          {entry.replyTo.author ? <span className="font-medium text-dc-text/80">{entry.replyTo.author === "bot" ? author.name : entry.replyTo.author}</span> : null}
          <span className="truncate">{entry.replyTo.text || translateMessage("a message")}</span>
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
            {isBot ? <span className="translate-y-[-1px] rounded-[3px] bg-[#5865f2] px-1 py-px text-[10px] leading-none font-semibold text-white"><T source={"APP"} /></span> : null}
            {!isBot && entry.byBuilder ? <span className="text-xs text-dc-muted"><T source={"sent by camel-builder"} /></span> : null}
            <Tip text={fullTime(entry.at, locale)} delay={300} lazy><time className="text-xs text-dc-muted">{discordTime(entry.at, Date.now(), locale)}</time></Tip>
            {entry.channel ? <span className="text-xs text-dc-muted"><T source={"in #"} />{entry.channel}</span> : null}
            {entry.to ? <Tip lazy text={t("Where this goes on Discord: the test channel shows it here")}><span className="text-xs font-medium text-dc-text/80">→ {entry.to}</span></Tip> : null}
            {entry.code ? <CodeTag code={entry.code} /> : null}
            {entry.costUsd ? <CostTag usd={entry.costUsd} /> : null}
          </div>
          {entry.pending ? (
            <div className="flex items-center gap-1.5 py-1 text-sm text-dc-muted">
              <span className="flex gap-0.5" aria-hidden>
                {[0, 1, 2].map((index) => <span key={index} className="size-1.5 animate-bounce rounded-full bg-dc-muted" style={{ animationDelay: `${index * 120}ms` }} />)}
              </span>
              {author.name}  <T source={"is thinking…"} /></div>
          ) : null}
          {entry.outcome && !entry.outcome.ok ? (
            entry.outcome.reason === "refused" ? <OutcomeRefused outcome={entry.outcome} /> : <OutcomeError outcome={entry.outcome} on={entry.failedOn ?? "that"} onFix={onFix} />
          ) : null}
          {message.content ? <div className="text-[15px] leading-[1.375rem] break-words whitespace-pre-wrap text-dc-text [&_strong]:font-semibold"><DiscordMarkdown text={message.content} /></div> : null}
          {message.embeds?.map((embed, index) => <EmbedView key={index} embed={embed} files={message.files} />)}
          {message.layout?.length ? <LayoutView layout={message.layout} files={message.files} onClick={(customId, label, values, modal) => onClick(customId, label, values, entry.messageId, modal)} /> : null}
          {message.files?.length && !message.layout?.length ? <FilesView files={message.files} /> : null}
          {message.components?.length ? <ComponentsView rows={message.components} onClick={(customId, label, values, modal) => onClick(customId, label, values, entry.messageId, modal)} /> : null}
          {entry.reactions?.length || entry.theirs?.length ? (
            <div className="mt-1 flex flex-wrap gap-1">
              {entry.reactions?.map((emoji, index) => (
                <Tip key={index} lazy text={translateMessage("{value1} reacted {value2}", { value1: author.name, value2: emoji })}>
                  <span className="inline-flex h-6 items-center gap-1 rounded-md border border-[#5865f2]/60 bg-[#5865f2]/15 px-1.5 text-sm">
                    {emoji} <span className="text-xs font-semibold text-dc-text">1</span>
                  </span>
                </Tip>
              ))}
              {entry.theirs?.map((emoji) => (
                <Tip key={`theirs-${emoji}`} text={onReact ? t("A reaction tried here: click to take it off") : null}>
                  <button
                    type="button"
                    disabled={!onReact}
                    aria-label={translateMessage("Take the {value1} reaction off", { value1: emoji })}
                    onClick={() => onReact?.(entry, emoji, "remove")}
                    className="inline-flex h-6 items-center gap-1 rounded-md border border-dc-muted/40 bg-white/5 px-1.5 text-sm hover:border-dc-muted"
                  >
                    {emoji} <span className="text-xs font-semibold text-dc-text">1</span>
                  </button>
                </Tip>
              ))}
            </div>
          ) : null}
          {entry.warning ? <div className="mt-1 text-xs text-warning"><T source={"Live:"} /> {entry.warning}</div> : null}
          {entry.blank ? (
            <div className="mt-1 text-xs text-dc-muted"><T source={"The bot got this with no text or files: without Message Content, Discord blanks a message that doesn't mention it."} /></div>
          ) : null}
          {message.ephemeral ? (
            <div className="mt-1 flex items-center gap-1 text-xs text-dc-muted">
              <Eye className="size-3.5" aria-hidden />  <T source={"Only you can see this"} /></div>
          ) : null}
          {entry.streaming ? (
            <span className="mt-0.5 flex gap-0.5" role="status" aria-label={translateMessage("{value1} is still writing", { value1: author.name })}>
              {[0, 1, 2].map((index) => <span key={index} className="size-1.5 animate-bounce rounded-full bg-dc-muted" style={{ animationDelay: `${index * 120}ms` }} />)}
            </span>
          ) : null}
          {entry.outcome?.ok ? <OutcomeLogs outcome={entry.outcome} /> : null}
        </div>
      </div>
    </article>
  );
}
