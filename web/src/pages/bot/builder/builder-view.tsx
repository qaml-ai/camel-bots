import type { ReactNode } from "react";
import type { Bot, Me } from "@/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useWide } from "@/lib/use-wide";
import { PreviewPane } from "../preview/preview-pane";
import { ChatPane } from "./chat-pane";
import { useBuilderChat } from "./use-builder-chat";

export type MobileView = "chat" | "try" | "dashboard";

/**
 * Chat with the builder on the left, try the bot on the right. On a phone they are one segmented control,
 * Chat · Try it, plus Dashboard once the bot is live (`dashboard`), so there is a single row of tabs.
 */
export function BuilderView({ bot, me, view, onView, dashboard }: {
  bot: Bot;
  me: Me;
  view: MobileView;
  onView: (view: MobileView) => void;
  dashboard?: ReactNode;
}) {
  const builder = useBuilderChat(bot);
  const wide = useWide();
  const fix = (text: string) => {
    void builder.chat?.send(text);
    onView("chat");
  };
  const chat = <ChatPane bot={bot} builder={builder} />;
  const preview = <PreviewPane bot={bot} me={me} onFix={builder.chat ? fix : undefined} />;

  if (wide) {
    return (
      <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1.1fr)]">
        <div className="flex min-h-0 flex-col border-r">{chat}</div>
        <div className="flex min-h-0 flex-col">{preview}</div>
      </div>
    );
  }
  const panel = "mt-2 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden";
  return (
    <Tabs value={view === "dashboard" && !dashboard ? "chat" : view} onValueChange={(value) => onView(value as MobileView)} className="flex min-h-0 flex-1 flex-col gap-0">
      <TabsList className={`mx-3 mt-2 grid w-auto ${dashboard ? "grid-cols-3" : "grid-cols-2"}`}>
        <TabsTrigger value="chat">Chat</TabsTrigger>
        <TabsTrigger value="try">Try it</TabsTrigger>
        {dashboard ? <TabsTrigger value="dashboard">Dashboard</TabsTrigger> : null}
      </TabsList>
      <TabsContent value="chat" forceMount className={panel}>{chat}</TabsContent>
      <TabsContent value="try" forceMount className={panel}>{preview}</TabsContent>
      {dashboard ? <TabsContent value="dashboard" className={panel}>{dashboard}</TabsContent> : null}
    </Tabs>
  );
}
