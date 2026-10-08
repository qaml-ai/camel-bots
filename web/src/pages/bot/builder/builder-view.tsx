import { useEffect, useState } from "react";
import type { Bot, Me } from "@/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { PreviewPane } from "../preview/preview-pane";
import { ChatPane } from "./chat-pane";
import { useBuilderChat } from "./use-builder-chat";

function useWide() {
  const query = "(min-width: 768px)";
  const [wide, setWide] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const change = () => setWide(media.matches);
    media.addEventListener("change", change);
    return () => media.removeEventListener("change", change);
  }, []);
  return wide;
}

/** Chat with the builder on the left, try the bot on the right; on a phone, the two are tabs. */
export function BuilderView({ bot, me }: { bot: Bot; me: Me }) {
  const builder = useBuilderChat(bot);
  const wide = useWide();
  const [tab, setTab] = useState("chat");
  const fix = (text: string) => {
    void builder.chat?.send(text);
    setTab("chat");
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
  return (
    <Tabs value={tab} onValueChange={setTab} className="flex min-h-0 flex-1 flex-col gap-0">
      <TabsList className="mx-3 mt-2 grid w-auto grid-cols-2">
        <TabsTrigger value="chat">Chat</TabsTrigger>
        <TabsTrigger value="try">Try it</TabsTrigger>
      </TabsList>
      <TabsContent value="chat" forceMount className="mt-2 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">{chat}</TabsContent>
      <TabsContent value="try" forceMount className="mt-2 flex min-h-0 flex-1 flex-col data-[state=inactive]:hidden">{preview}</TabsContent>
    </Tabs>
  );
}
