import { useEffect, useRef } from "react";
import type { Bot } from "@/api";
import { BotAvatar } from "@/components/bot-avatar";
import { Skeleton } from "@/components/ui/skeleton";
import { ChatMessageView, Thinking } from "./chat-message";
import { Composer } from "./composer";
import type { useBuilderChat } from "./use-builder-chat";

const IDEAS = ["Add a /help command", "Make the replies more playful", "Add a button to do it again"];

export function ChatPane({ bot, builder }: { bot: Bot; builder: ReturnType<typeof useBuilderChat> }) {
  const { chat, snapshot, failed } = builder;
  const scroller = useRef<HTMLDivElement>(null);
  const busy = snapshot.status === "streaming" || snapshot.status === "submitted";
  const last = snapshot.messages.at(-1);

  // Follow the conversation while it grows, unless the person scrolled up to read.
  const pinned = useRef(true);
  useEffect(() => {
    const element = scroller.current;
    if (element && pinned.current) element.scrollTop = element.scrollHeight;
  }, [snapshot.messages]);

  return (
    <section aria-label="Builder" className="flex min-h-0 flex-1 flex-col">
      <div
        ref={scroller}
        onScroll={(event) => {
          const element = event.currentTarget;
          pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
        }}
        className="min-h-0 flex-1 overflow-y-auto"
        aria-live="polite"
        aria-busy={busy}
      >
        <div className="mx-auto max-w-2xl space-y-6 px-4 py-6">
          {!chat && !failed ? (
            <div className="space-y-4">
              <Skeleton className="ml-auto h-12 w-2/3 rounded-2xl" />
              <Skeleton className="h-24 w-5/6 rounded-2xl" />
            </div>
          ) : null}
          {failed ? <p className="text-sm text-destructive">The builder isn't available right now: {failed}</p> : null}
          {chat && snapshot.messages.length === 0 && !busy ? (
            <div className="py-8 text-center">
              <BotAvatar emoji={bot.avatarEmoji} size="lg" className="mx-auto" />
              <h2 className="mt-4 font-semibold">What should {bot.name} do next?</h2>
              <p className="mt-1 text-sm text-muted-foreground">Ask for anything. Try it on the right as it changes.</p>
              <div className="mt-5 flex flex-wrap justify-center gap-2">
                {IDEAS.map((idea) => (
                  <button key={idea} type="button" onClick={() => chat.send(idea)} className="rounded-full border bg-card px-3 py-1.5 text-sm text-muted-foreground hover:text-foreground">
                    {idea}
                  </button>
                ))}
              </div>
            </div>
          ) : null}
          {snapshot.messages.map((message) => (
            <ChatMessageView key={message.id} message={message} latest={message === last} />
          ))}
          {busy && last?.role === "user" ? <Thinking /> : null}
        </div>
      </div>
      <Composer busy={busy} disabled={!chat} onSend={(text) => void chat?.send(text)} onStop={() => void chat?.stop()} />
    </section>
  );
}
