import { useI18n as useMessageTranslation } from "@/i18n";
import { useState, type ReactNode } from "react";
import type { LayoutComponent, LayoutMedia, OutgoingMessage } from "@/api";
import { DiscordMarkdown } from "./discord-text";
import { cn } from "@/lib/utils";
import { Tip } from "@/components/ui/tooltip";
import { ButtonView, ComponentsView, FilesView, type ComponentClick } from "./message-parts";
import { VideoPlayer } from "./media-player";
import { accent, attachedFile, galleryColumns, mediaSource, textLines } from "./layout";

import {T, useI18n} from "@/i18n";

/** A layout message (Discord's Components V2): containers, sections, text, galleries, files, separators and rows. */

type File = NonNullable<OutgoingMessage["files"]>[number];
type Click = ComponentClick;

/** Hidden behind a blur until clicked, as Discord's spoilers are. */
function Spoiler({ children, className }: { children: ReactNode; className?: string }) {
  const { t } = useI18n();
  const [shown, setShown] = useState(false);
  if (shown) return <div className={className}>{children}</div>;
  return (
    <button type="button" aria-label={t("Spoiler: show it")} onClick={() => setShown(true)} className={cn("relative block overflow-hidden text-left", className)}>
      {/* Inert: a player's buttons under the blur take no Tab. */}
      <div aria-hidden inert className="pointer-events-none blur-xl">{children}</div>
      <span className="absolute inset-0 grid place-items-center">
        <span className="rounded-full bg-black/70 px-3 py-1 text-xs font-semibold tracking-wide text-white"><T source={"SPOILER"} /></span>
      </span>
    </button>
  );
}

const spoiled = (spoiler: boolean | undefined, node: ReactNode, className?: string) => (spoiler ? <Spoiler className={className}>{node}</Spoiler> : node);

function TextView({ content }: { content: string }) {
  return (
    <div className="text-[15px] leading-[1.375rem] break-words text-dc-text [&_strong]:font-semibold">
      {textLines(content).map((line, index) => {
        const text = <DiscordMarkdown text={line.text} />;
        if (line.kind === "h1") return <div key={index} className="mt-1 text-2xl leading-8 font-bold">{text}</div>;
        if (line.kind === "h2") return <div key={index} className="mt-1 text-xl leading-7 font-bold">{text}</div>;
        if (line.kind === "h3") return <div key={index} className="mt-1 text-base font-bold">{text}</div>;
        if (line.kind === "small") return <div key={index} className="text-xs text-dc-muted">{text}</div>;
        return <div key={index} className="min-h-[1.375rem] whitespace-pre-wrap">{text}</div>;
      })}
    </div>
  );
}

/** An image or video: where it's kept, or its name when it isn't. */
function Media({ media, files, className }: { media: LayoutMedia; files?: readonly File[]; className: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const source = mediaSource(media.url, files);
  const body = !source ? (
    <div className={cn("grid place-items-center bg-dc-muted/15 p-2 text-center text-xs break-all text-dc-muted", className)}>{media.url.slice("attachment://".length)}</div>
  ) : source.video ? (
    <VideoPlayer src={source.src} label={media.description ?? translateMessage("video")} className={className} />
  ) : (
    // Its description on hover, for the eye: a screen reader has it already as the picture's words.
    <Tip text={media.description} describe={false}><img src={source.src} alt={media.description ?? ""} className={cn("object-cover", className)} /></Tip>
  );
  return <>{spoiled(media.spoiler, body)}</>;
}

function Component({ component, files, onClick, disabled }: { component: LayoutComponent; files?: readonly File[]; onClick: Click; disabled?: boolean }) {
  switch (component.type) {
    case "container":
      return spoiled(component.spoiler, (
        <div
          data-layout="container"
          className={cn("grid max-w-[560px] gap-2 rounded-lg border border-dc-muted/20 bg-dc-embed p-4", component.accentColor !== undefined && "border-l-4")}
          style={{ borderLeftColor: accent(component.accentColor) }}
        >
          {component.components.map((child, index) => <Component key={index} component={child} files={files} onClick={onClick} disabled={disabled} />)}
        </div>
      ), "max-w-[560px] rounded-lg");
    case "section":
      return (
        <div data-layout="section" className="flex items-start gap-4">
          <div className="grid min-w-0 flex-1 gap-1">{[component.text].flat().map((text, index) => <TextView key={index} content={text} />)}</div>
          {component.accessory.type === "thumbnail" ? (
            <Media media={component.accessory} files={files} className="size-[85px] shrink-0 rounded-lg" />
          ) : (
            <div className="shrink-0"><ButtonView button={component.accessory} onClick={onClick} disabled={disabled} /></div>
          )}
        </div>
      );
    case "text":
      return <TextView content={component.content} />;
    case "gallery": {
      const columns = galleryColumns(component.items.length);
      return (
        <div data-layout="gallery" className="grid max-w-[520px] gap-1 overflow-hidden rounded-lg" style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}>
          {component.items.map((item, index) => (
            <Media key={index} media={item} files={files} className={cn("w-full", columns === 1 ? "max-h-80" : "aspect-square")} />
          ))}
        </div>
      );
    }
    case "file": {
      const file = attachedFile(component.url, files) ?? { name: component.url.replace(/^attachment:\/\//, ""), contentType: "application/octet-stream", size: 0 };
      return <>{spoiled(component.spoiler, <FilesView files={[{ ...file, contentType: "application/octet-stream" }]} />, "max-w-[432px] rounded-md")}</>;
    }
    case "separator":
      return component.divider === false
        ? <div role="presentation" className={component.spacing === "large" ? "h-4" : "h-1"} />
        : <hr className={cn("border-dc-muted/25", component.spacing === "large" ? "my-3" : "my-1")} />;
    case "row":
      return <ComponentsView rows={[component]} onClick={onClick} disabled={disabled} flush />;
  }
}

export function LayoutView({ layout, files, onClick, disabled }: { layout: LayoutComponent[]; files?: readonly File[]; onClick: Click; disabled?: boolean }) {
  return (
    <div className="mt-1 grid gap-2">
      {layout.map((component, index) => <Component key={index} component={component} files={files} onClick={onClick} disabled={disabled} />)}
    </div>
  );
}
