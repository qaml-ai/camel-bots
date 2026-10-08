import { ExternalLink } from "lucide-react";
import type { MessageButton, MessageSelect, OutgoingMessage } from "@/api";
import { Markdown } from "@/components/markdown";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** Embeds, buttons and selects, styled like Discord's. */

type Embed = NonNullable<OutgoingMessage["embeds"]>[number];

const hex = (color?: number) => (color === undefined ? "var(--border)" : `#${color.toString(16).padStart(6, "0")}`);

export function EmbedView({ embed }: { embed: Embed }) {
  return (
    <div className="mt-1 grid max-w-[432px] gap-2 rounded-[4px] border-l-4 bg-dc-embed p-3 pr-4 text-sm" style={{ borderLeftColor: hex(embed.color) }}>
      <div className="flex gap-3">
        <div className="min-w-0 flex-1 space-y-1.5">
          {embed.title ? (
            <div className="font-semibold text-dc-text">
              {embed.url ? <a href={embed.url} target="_blank" rel="noreferrer" className="text-[#00a8fc] hover:underline">{embed.title}</a> : <Markdown text={embed.title} />}
            </div>
          ) : null}
          {embed.description ? <div className="text-dc-text/90 [&_strong]:font-semibold"><Markdown text={embed.description} /></div> : null}
          {embed.fields?.length ? (
            <div className="grid grid-cols-3 gap-2">
              {embed.fields.map((field, index) => (
                <div key={index} className={cn(field.inline ? "col-span-1" : "col-span-3")}>
                  <div className="text-xs font-semibold text-dc-text">{field.name}</div>
                  <div className="text-dc-text/90"><Markdown text={field.value} /></div>
                </div>
              ))}
            </div>
          ) : null}
        </div>
        {embed.thumbnail ? <img src={embed.thumbnail.url} alt="" className="size-16 rounded object-cover" /> : null}
      </div>
      {embed.image ? <img src={embed.image.url} alt="" className="max-h-72 rounded object-cover" /> : null}
      {embed.footer ? <div className="text-xs text-dc-muted">{embed.footer.text}</div> : null}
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

export function ComponentsView({ rows, onClick, disabled }: { rows: NonNullable<OutgoingMessage["components"]>; onClick: (customId: string, label: string, values?: string[]) => void; disabled?: boolean }) {
  return (
    <div className="mt-2 space-y-2">
      {rows.map((row, index) => (
        <div key={index} className="flex flex-wrap gap-2">
          {row.components.map((component, i) =>
            component.type === "button" ? (
              <ButtonView key={i} button={component} onClick={onClick} disabled={disabled} />
            ) : (
              <SelectView key={i} select={component} onClick={onClick} disabled={disabled} />
            ),
          )}
        </div>
      ))}
    </div>
  );
}

function ButtonView({ button, onClick, disabled }: { button: MessageButton; onClick: (customId: string, label: string) => void; disabled?: boolean }) {
  const style = buttonStyles[button.url ? "link" : (button.style ?? "secondary")];
  const content = (
    <>
      {button.emoji ? <span aria-hidden>{button.emoji}</span> : null}
      {button.label}
      {button.url ? <ExternalLink className="size-3.5" /> : null}
    </>
  );
  const className = cn("inline-flex h-8 items-center gap-1.5 rounded-[3px] px-4 text-sm font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50", style);
  if (button.url)
    return <a href={button.url} target="_blank" rel="noreferrer" className={className}>{content}</a>;
  return (
    <button type="button" className={className} disabled={disabled || button.disabled || !button.customId} onClick={() => button.customId && onClick(button.customId, button.label)}>
      {content}
    </button>
  );
}

function SelectView({ select, onClick, disabled }: { select: MessageSelect; onClick: (customId: string, label: string, values?: string[]) => void; disabled?: boolean }) {
  return (
    <Select disabled={disabled} onValueChange={(value) => onClick(select.customId, select.options.find((option) => option.value === value)?.label ?? value, [value])}>
      <SelectTrigger className="w-full max-w-[400px] rounded-[4px] border-none bg-dc-input text-dc-text">
        <SelectValue placeholder={select.placeholder ?? "Make a selection"} />
      </SelectTrigger>
      <SelectContent>
        {select.options.map((option) => (
          <SelectItem key={option.value} value={option.value}>{option.label}</SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
