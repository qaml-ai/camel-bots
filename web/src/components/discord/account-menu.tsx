import { LogOut } from "lucide-react";
import type { Me } from "@/api";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useSignOut } from "@/components/user-menu";

/** Your Discord picture, or your initial. */
function Face({ me, className }: { me: Me; className?: string }) {
  return (
    <Avatar className={className}>
      {me.avatarUrl ? <AvatarImage src={me.avatarUrl} alt="" /> : null}
      <AvatarFallback className="bg-brand text-[0.42em] font-bold text-white">{me.name.slice(0, 1).toUpperCase()}</AvatarFallback>
    </Avatar>
  );
}

/**
 * Your avatar at the bottom of the rail, and the only account-level things: who you're signed in as, and Sign out (all
 * the API has: GET /api/me, POST /auth/logout). It opens beside the rail, from the avatar up.
 */
export function AccountMenu({ me }: { me: Me }) {
  const signOut = useSignOut();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${me.name}: your account`}
        className="rounded-full transition-shadow outline-none hover:ring-2 hover:ring-input focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:ring-2 data-[state=open]:ring-input"
      >
        <Face me={me} className="size-9 text-[36px]" />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="end" sideOffset={14} className="min-w-[220px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
        <DropdownMenuLabel className="flex items-center gap-2.5 px-2 py-1.5 font-normal">
          <Face me={me} className="size-8 text-[32px]" />
          <span className="grid min-w-0">
            <span className="truncate font-semibold text-dc-strong">{me.name}</span>
            <span className="text-xs text-muted-foreground">Signed in with Discord</span>
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
        <DropdownMenuItem onSelect={() => void signOut()} className="gap-2.5">
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
