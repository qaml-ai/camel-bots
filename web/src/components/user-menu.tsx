import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { LogOut, Moon, Sun } from "lucide-react";
import { api, type Me } from "@/api";
import { keys } from "@/api/queries";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useTheme } from "@/lib/theme";
import { cn } from "@/lib/utils";

export function UserAvatar({ me, className, initialClassName }: { me: Me; className?: string; initialClassName?: string }) {
  return (
    <Avatar className={className}>
      {me.avatarUrl ? <AvatarImage src={me.avatarUrl} alt="" /> : null}
      <AvatarFallback className={cn("bg-brand text-brand-foreground text-xs font-semibold", initialClassName)}>{me.name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

/** Sign out, forget the signed-in person and their bots, and go back to the start. */
export function useSignOut() {
  const client = useQueryClient();
  const navigate = useNavigate();
  return async () => {
    await api.signOut();
    client.setQueryData(keys.me, null);
    client.removeQueries({ queryKey: keys.bots });
    void navigate({ to: "/" });
  };
}

export function UserMenu({ me }: { me: Me }) {
  const { theme, setTheme, forced } = useTheme();
  const signOut = useSignOut();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" className="rounded-full" aria-label={`Account: ${me.name}`}>
          <UserAvatar me={me} className="size-8" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-52">
        <DropdownMenuLabel className="font-normal">
          <div className="text-sm font-medium">{me.name}</div>
          <div className="text-xs text-muted-foreground">Signed in with Discord</div>
        </DropdownMenuLabel>
        <DropdownMenuSeparator />
        {forced ? null : (
          <DropdownMenuItem onSelect={() => setTheme(theme === "dark" ? "light" : "dark")}>
            {theme === "dark" ? <Sun /> : <Moon />}
            {theme === "dark" ? "Light mode" : "Dark mode"}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => void signOut()}>
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
