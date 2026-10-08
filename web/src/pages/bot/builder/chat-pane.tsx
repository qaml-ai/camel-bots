import { useEffect, useRef, useState } from "react";
import type { Bot } from "@/api";
import { dropDraft, peekDraft } from "@/lib/builder-draft";
import { BotAvatar } from "@/components/bot-avatar";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { ChatMessageView, Thinking } from "./chat-message";
import { Composer } from "./composer";
import type { useBuilderChat } from "./use-builder-chat";

const IDEAS = ["Add a /help command", "Make the replies more playful", "Add a button to do it again"];

export function ChatPane({ bot, builder }: { bot: Bot; builder: ReturnType<typeof useBuilderChat> }) {
  const { chat, snapshot, problem, retry } = builder;
  const scroller = useRef<HTMLDivElement>(null);
  const busy = snapshot.status === "streaming" || snapshot.status === "submitted";
  const last = snapshot.messages.at(-1);
  // A message handed over by the page that opened the builder ("Ask camel-builder to fix"); used once.
  const [handed] = useState(() => peekDraft(bot.id));
  useEffect(() => dropDraft(bot.id), [bot.id]);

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
          {/* The conversation is loading: never the empty state, which would say there is none. */}
          {!problem && !(chat && snapshot.loaded) && snapshot.messages.length === 0 ? (
            <div role="status" aria-label="Loading the conversation" className="space-y-4">
              <Skeleton className="ml-auto h-12 w-2/3 rounded-2xl" />
              <Skeleton className="h-24 w-5/6 rounded-2xl" />
            </div>
          ) : null}
          {problem ? (
            <div role="alert" className="flex flex-wrap items-center gap-3 rounded-xl border border-warning/30 bg-warning/10 px-4 py-3 text-sm">
              <div className="min-w-0 flex-1">
                <p>The builder can't connect right now. {problem.text}</p>
                {problem.detail ? (
                  <details className="mt-1 text-xs text-muted-foreground">
                    <summary className="cursor-pointer">Details</summary>
                    <p className="mt-1 break-words">{problem.detail}</p>
                  </details>
                ) : null}
              </div>
              <Button size="sm" variant="outline" onClick={retry}>Try again</Button>
            </div>
          ) : null}
          {chat && snapshot.loaded && !problem && snapshot.messages.length === 0 && !busy ? (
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
      <Composer busy={busy} disabled={!chat} initial={handed} onSend={(text) => void chat?.send(text)} onStop={() => void chat?.stop()} />
    </section>
  );
}
