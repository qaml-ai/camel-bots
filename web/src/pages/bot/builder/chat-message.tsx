import type { AssistantChatMessage, ChatMessage, ToolPart } from "@camelai/run/chat";
import { Sparkles } from "lucide-react";
import { Markdown } from "@/components/markdown";
import { cn } from "@/lib/utils";
import { Steps } from "./steps";

/** Text still arriving: hide a "**" or "`" that hasn't closed yet, so half-written bold doesn't flash. */
function settle(text: string): string {
  let out = text;
  if ((out.match(/\*\*/g)?.length ?? 0) % 2) out = out.replace(/\*\*(?!.*\*\*)/s, "");
  if ((out.match(/`/g)?.length ?? 0) % 2) out = out.replace(/`(?!.*`)/s, "");
  return out;
}

type Block = { kind: "steps"; parts: ToolPart[]; key: string } | { kind: "text"; text: string; key: string; streaming: boolean };

/** Consecutive tool calls become one steps group; text becomes prose. */
function blocks(message: AssistantChatMessage): Block[] {
  const out: Block[] = [];
  for (const part of message.parts) {
    if (part.type === "tool") {
      const last = out.at(-1);
      if (last?.kind === "steps") last.parts.push(part);
      else out.push({ kind: "steps", parts: [part], key: part.id });
    } else if (part.type === "text" && part.text.trim()) {
      out.push({ kind: "text", text: part.text, key: part.id, streaming: part.streaming });
    }
  }
  return out;
}

export function BuilderAvatar() {
  return (
    <span aria-hidden className="grid size-7 shrink-0 place-items-center rounded-full bg-brand text-brand-foreground">
      <Sparkles className="size-3.5" />
    </span>
  );
}

export function ChatMessageView({ message, latest }: { message: ChatMessage; latest: boolean }) {
  if (message.role === "user") {
    return (
      <div className="flex justify-end">
        <div className="max-w-[85%] rounded-2xl rounded-br-md bg-brand px-4 py-2.5 text-[15px] leading-relaxed whitespace-pre-wrap text-brand-foreground">
          {message.text}
          {message.status === "failed" ? <div className="mt-1 text-xs opacity-80">Didn't send. {message.error?.message}</div> : null}
        </div>
      </div>
    );
  }
  const items = blocks(message);
  return (
    <div className="flex gap-3">
      <BuilderAvatar />
      <div className="min-w-0 flex-1 space-y-3 pt-0.5">
        {items.map((block) =>
          block.kind === "steps" ? (
            <Steps key={block.key} parts={block.parts} active={latest && message.streaming && block === items.at(-1)} />
          ) : (
            <div
              key={block.key}
              className={cn(
                "text-[15px] leading-relaxed [&_strong]:font-semibold",
                block.streaming && "[&>*:last-child]:after:ml-0.5 [&>*:last-child]:after:animate-pulse [&>*:last-child]:after:text-muted-foreground [&>*:last-child]:after:content-['▍']",
              )}
            >
              <Markdown text={block.streaming ? settle(block.text) : block.text} blocks />
            </div>
          ),
        )}
        {message.stopReason === "aborted" ? <p className="text-sm text-muted-foreground">Stopped.</p> : null}
        {message.stopReason === "error" ? <p className="text-sm text-destructive">The builder ran into a problem{message.error ? `: ${message.error}` : "."} Try again.</p> : null}
      </div>
    </div>
  );
}

export function Thinking() {
  return (
    <div className="flex items-center gap-3" role="status">
      <BuilderAvatar />
      <span className="flex gap-1" aria-label="The builder is thinking">
        {[0, 1, 2].map((index) => (
          <span key={index} className="size-1.5 animate-bounce rounded-full bg-muted-foreground" style={{ animationDelay: `${index * 120}ms` }} />
        ))}
      </span>
    </div>
  );
}
