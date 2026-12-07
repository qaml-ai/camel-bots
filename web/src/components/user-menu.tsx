import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { api, type Me } from "@/api";
import { keys } from "@/api/queries";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { cn } from "@/lib/utils";
import { resetBuilderChats } from "@/pages/discord/chat/builder-chat-store";
import { resetChatUi } from "@/pages/discord/chat/chat-store";

import { useI18n } from "@/i18n";
export function UserAvatar({ me, className, initialClassName }: { me: Me; className?: string; initialClassName?: string }) {
  const { t } = useI18n();
  return (
    <Avatar className={className}>
      {me.avatarUrl ? <AvatarImage src={me.avatarUrl} alt={t("")} /> : null}
      <AvatarFallback className={cn("bg-brand text-brand-foreground text-xs font-semibold", initialClassName)}>{me.name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

/**
 * Sign out, forget the signed-in person and their bots, and go back to the start: whatever is unsaved (a bot page holds
 * leaving it back while it is), since there is nobody left to save it for.
 */
export function useSignOut() {
  const client = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    await api.signOut();
    resetBuilderChats();
    resetChatUi();
    client.setQueryData(keys.me, null);
    client.removeQueries({ queryKey: keys.bots });
    void navigate({ to: "/", ignoreBlocker: true });
  };
}
