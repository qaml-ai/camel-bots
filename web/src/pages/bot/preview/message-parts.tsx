import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { Download, ExternalLink, Paperclip } from "lucide-react";
import { useId, useState } from "react";
import type { MessageButton, MessagePicker, MessageSelect, OutgoingMessage } from "@/api";
import { Markdown } from "@/components/markdown";
import { Select } from "@/components/discord/controls";
import { DiscordMarkdown } from "./discord-text";
import { AudioPlayer, VideoPlayer, VoicePlayer } from "./media-player";
import { cn } from "@/lib/utils";

import { useI18n } from "@/i18n";
/** Embeds, buttons and selects, styled like Discord's. */

type Embed = NonNullable<OutgoingMessage["embeds"]>[number];

const hex = (color?: number) => (color === undefined ? "var(--border)" : `#${color.toString(16).padStart(6, "0")}`);

type File = NonNullable<OutgoingMessage["files"]>[number];

export function EmbedView({ embed, files }: { embed: Embed; files?: readonly File[] }) {
  return (
    <div className="mt-1 grid max-w-[432px] gap-2 rounded-[4px] border-l-4 bg-dc-embed p-3 pr-4 text-sm" style={{ borderLeftColor: hex(embed.color) }}>
      <div className="flex gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          {embed.title ? (
            <div className="font-semibold text-dc-text">
              {embed.url ? <a href={embed.url} target="_blank" rel="noreferrer" className="text-[#00a8fc] hover:underline">{embed.title}</a> : <Markdown text={embed.title} />}
            </div>
          ) : null}
          {embed.description ? <div className="text-dc-text/90 [&_strong]:font-semibold"><DiscordMarkdown text={embed.description} /></div> : null}
          {embed.fields?.length ? (
            <div className="grid grid-cols-3 gap-2">
              {embed.fields.map((field, index) => (
                <div key={index} className={cn(field.inline ? "col-span-1" : "col-span-3")}>
                  <div className="text-xs font-semibold text-dc-text">{field.name}</div>
                  <div className="text-dc-text/90"><DiscordMarkdown text={field.value} /></div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
        {embed.thumbnail ? <EmbedImage url={embed.thumbnail.url} files={files} thumbnail /> : null}
      </div>
      {embed.image ? <EmbedImage url={embed.image.url} files={files} /> : null}
      {embed.footer ? <div className="text-xs text-dc-muted">{embed.footer.text}</div> : null}
    </div>
  );
}

/** An embed's image: one of the message's files (`attachment://`) where it's kept, or its name when it isn't. */
function EmbedImage({ url, thumbnail, files }: { url: string; thumbnail?: boolean; files?: readonly File[] }) {
  const { t } = useI18n();
  const attached = url.startsWith("attachment://") ? files?.find((file) => file.name === url.slice("attachment://".length))?.url : undefined;
  if (attached) url = attached;
  else if (url.startsWith("attachment://")) {
    return (
      <div className={cn("grid place-items-center rounded bg-dc-muted/15 p-2 text-center text-xs break-all text-dc-muted", thumbnail ? "size-16" : "h-40")}>
        {url.slice("attachment://".length)}
      </div>
    );
  }
  return <img src={url} alt={t("")} className={thumbnail ? "size-16 rounded object-cover" : "max-h-72 rounded object-cover"} />;
}

const size = (bytes: number) => (bytes >= 1024 * 1024 ? translateText("{value1} MB", { value1: String((bytes / 1024 / 1024).toFixed(1)) }) : bytes >= 1024 ? translateText("{value1} KB", { value1: String(Math.round(bytes / 1024)) }) : translateText("{value1} bytes", { value1: String(bytes) }));

/**
 * A message's files: images shown; audio, a voice message and video in Discord's own players (media-player.tsx); the
 * rest by name, to download once kept.
 */
export function FilesView({ files }: { files: readonly File[] }) {
  return (
    <div className="mt-1 flex flex-col items-start gap-2">
      {files.map((file, index) => {
        if (file.url && /^image\/(png|jpeg|gif|webp)$/.test(file.contentType)) {
          return (
            <a key={index} href={file.url} target="_blank" rel="noreferrer" className="block max-w-[400px] overflow-hidden rounded-lg">
              <img src={file.url} alt={file.name} className="max-h-72 object-contain" />
            </a>
          );
        }
        if (file.url && file.contentType.startsWith("audio/")) {
          // A voice message's waveform is made up from the file (no waveform is kept): its size tells two apart.
          return file.voice
            ? <VoicePlayer key={index} src={file.url} seconds={file.voice.seconds} seed={`${file.name}:${file.size}`} />
            : <AudioPlayer key={index} src={file.url} name={file.name} size={size(file.size)} />;
        }
        if (file.url && file.contentType.startsWith("video/")) {
          return <VideoPlayer key={index} src={file.url} label={file.name} file={{ name: file.name, size: size(file.size) }} />;
        }
        return (
          <div key={index} className="flex max-w-[432px] items-center gap-2 rounded-md border border-dc-muted/20 bg-dc-embed px-3 py-2 text-sm">
            <Paperclip aria-hidden className="size-4 shrink-0 text-dc-muted" />
            {file.url ? (
              <a href={file.url} download={file.name} className="truncate text-[#00a8fc] hover:underline">{file.name}</a>
            ) : (
              <span className="truncate text-[#00a8fc]">{file.name}</span>
            )}
            <span className="shrink-0 text-xs text-dc-muted">{size(file.size)}</span>
            {file.url ? <Download aria-hidden className="size-3.5 shrink-0 text-dc-muted" /> : null}
          </div>
        );
      })}
    </div>
  );
}

const buttonStyles: Record<NonNullable<MessageButton["style"]>, string> = {
  primary: "bg-[#5865f2] text-white hover:bg-[#4752c4]",
  secondary: "bg-[#6d6f78]/20 text-dc-text hover:bg-[#6d6f78]/30 dark:bg-[#4e5058] dark:text-white dark:hover:bg-[#6d6f78]",
  success: "bg-[#248046] text-white hover:bg-[#1a6334]",
  danger: "bg-[#da373c] text-white hover:bg-[#a12828]",
  link: "bg-[#6d6f78]/20 text-dc-text hover:bg-[#6d6f78]/30 dark:bg-[#4e5058] dark:text-white",
};

/** A component used: its custom id and label, a select's values, and the form a button opens (`modal`). */
export type ComponentClick = (customId: string, label: string, values?: string[], modal?: string) => void;

/** What a member, role, mentionable or channel select offers in the test server (the names the preview takes). */
export const TEST_SERVER_PICKS: Record<MessagePicker["type"], Array<{ value: string; label: string }>> = (() => {
  const people = [{ value: "you", label: "You" }, { value: "alex", label: "Alex" }, { value: "sam", label: "Sam" }];
  const roles = [{ value: "moderator", label: "@Moderator" }, { value: "member", label: "@Member" }];
  return { userSelect: people, roleSelect: roles, mentionableSelect: [...people, ...roles], channelSelect: [{ value: "try", label: "#this channel" }, { value: "general", label: "#general" }] };
})();

export function ComponentsView({ rows, onClick, disabled, flush }: {
  rows: NonNullable<OutgoingMessage["components"]>; onClick: ComponentClick; disabled?: boolean;
  /** In a layout: no space above it of its own. */
  flush?: boolean;
}) {
  return (
    <div className={cn("space-y-2", !flush && "mt-2")}>
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap gap-2">
          {row.components.map((component, i) =>
            component.type === "button" ? (
              <ButtonView key={i} button={component} onClick={onClick} disabled={disabled} />
            ) : component.type === "select" ? (
              <SelectView key={i} select={component} onClick={onClick} disabled={disabled} />
            ) : (
              <SelectView
                key={i}
                select={{ type: "select", customId: component.customId, placeholder: component.placeholder, options: TEST_SERVER_PICKS[component.type], min: component.min, max: component.max }}
                onClick={onClick}
                disabled={disabled || component.disabled}
              />
            ),
          )}
        </div>
      ))}
    </div>
  );
}

/** A Discord emoji: Unicode ("📁") or a custom server emoji (`<:name:id>` / `<a:name:id>`). */
export function EmojiView({ emoji }: { emoji: string }) {
  const custom = /^<(a?):([A-Za-z0-9_]{2,32}):(\d{15,21})>$/.exec(emoji.trim());
  if (custom) {
    const [, animated, name, id] = custom;
    return (
      <img
        src={`https://cdn.discordapp.com/emojis/${id}.${animated === "a" ? "gif" : "webp"}?size=48`}
        alt={`:${name}:`}
        aria-hidden
        referrerPolicy="no-referrer"
        className="inline-block size-4 shrink-0 object-contain"
      />
    );
  }
  return <span aria-hidden className="shrink-0">{emoji}</span>;
}

export function ButtonView({ button, onClick, disabled }: { button: MessageButton; onClick: ComponentClick; disabled?: boolean }) {
  const style = buttonStyles[button.url ? "link" : (button.style ?? "secondary")];
  const content = (
    <>
      {button.emoji ? <EmojiView emoji={button.emoji} /> : null}
      {button.label}
      {button.url ? <ExternalLink className="size-3.5" /> : null}
    </>
  );
  const className = cn("inline-flex h-8 items-center gap-1.5 rounded-[3px] px-4 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50", style);
  if (button.url)
    return <a href={button.url} target="_blank" rel="noreferrer" className={className}>{content}</a>;
  return (
    <button type="button" className={className} disabled={disabled || button.disabled || !button.customId} onClick={() => button.customId && onClick(button.customId, button.label, undefined, button.modal)}>
      {content}
    </button>
  );
}

/**
 * A select in a message, as Discord draws one: its placeholder until something is chosen (or the choices the message
 * marks `default`), each choice's emoji before its label and its words under it. One choice is sent as it's picked. A
 * select of several (`max` over 1) ticks its choices in the list and sends them as the list closes, when there are at
 * least `min` (1 unless it says) and they differ from what it opened with, as Discord's does. Once sent, it shows its
 * placeholder (or its defaults) again, as Discord's does after the bot answers, so the same choice can be tried twice.
 * Closed with too few ticked, nothing is sent, the ticks go back, and a line under it says how many it needs until it
 * opens again. `disabled` on the select greys it, as on Discord.
 */
function SelectView({ select, onClick, disabled }: { select: MessageSelect; onClick: ComponentClick; disabled?: boolean }) {
  const { t: translateMessage } = useMessageTranslation();
  // What the message chose to start with (`default`): the field shows it, and shows it again once a pick is sent.
  const defaults = select.options.filter((option) => option.default).map((option) => option.value);
  const [ticked, setTicked] = useState<string[]>(defaults);
  const [short, setShort] = useState(false);
  const shortId = useId();
  const placeholder = select.placeholder ?? translateMessage("Make a selection");
  const choices = select.options.map((option) => ({
    value: option.value, label: option.label, description: option.description,
    icon: option.emoji ? <EmojiView emoji={option.emoji} /> : undefined,
  }));
  const labelOf = (value: string) => select.options.find((option) => option.value === value)?.label ?? value;
  const least = select.min ?? 1;
  const off = disabled || select.disabled;
  if ((select.max ?? 1) > 1) {
    return (
      // A press on it (opening the list, or in the list) takes the line away; closing short brings it back.
      <div className="grid w-full max-w-[400px] gap-1" onClickCapture={() => setShort(false)}>
        <Select
          multiple
          value={ticked}
          choices={choices}
          max={select.max}
          placeholder={placeholder}
          aria-label={placeholder}
          disabled={off}
          invalid={short}
          describedBy={short ? shortId : undefined}
          onChange={setTicked}
          onClose={() => {
            const values = select.options.map((option) => option.value).filter((value) => ticked.includes(value));
            setTicked(defaults);
            // Closed as it opened (nothing ticked, or its defaults as they were): nothing to send.
            if (values.length === defaults.length && values.every((value) => defaults.includes(value))) return;
            if (values.length < least) setShort(true);
            else onClick(select.customId, values.map(labelOf).join(", "), values, select.modal);
          }}
        />
        {short ? <p id={shortId} className="text-sm text-dc-red-text">{translateMessage("Pick at least {count}.", { count: least })}</p> : null}
      </div>
    );
  }
  return (
    <Select
      value={defaults[0] ?? ""}
      choices={choices}
      placeholder={placeholder}
      aria-label={placeholder}
      disabled={off}
      className="max-w-[400px]"
      onChange={(value) => onClick(select.customId, labelOf(value), [value], select.modal)}
    />
  );
}
