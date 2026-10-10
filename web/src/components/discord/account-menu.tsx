import { LogOut } from "lucide-react";
import { toast } from "sonner";
import type { Me } from "@/api";
import { useUpdateMe } from "@/api/queries";
import { DropdownMenu, DropdownMenuCheckboxItem, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { UserAvatar, useSignOut } from "@/components/user-menu";
import { focusSignInNext } from "@/pages/discord/signed-out";

// Your initial, at the size of its avatar (`text-[36px]` on it).
const initial = "text-[0.42em] font-bold text-white";

/**
 * Your avatar at the bottom of the rail, and the only account-level things: who you're signed in as, whether you're
 * told when a bot goes offline (PATCH /api/me), whether we email them at all (the address Discord gave at sign-in), and
 * Sign out (POST /auth/logout). It opens beside the rail, from the
 * avatar up.
 */
export function AccountMenu({ me }: { me: Me }) {
  const signOut = useSignOut();
  const update = useUpdateMe();
  const notify = me.notifyOffline ?? true;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`${me.name}: your account`}
        className="rounded-full transition-shadow outline-none hover:ring-2 hover:ring-input focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-[state=open]:ring-2 data-[state=open]:ring-input"
      >
        <UserAvatar me={me} className="size-9 text-[36px]" initialClassName={initial} />
      </DropdownMenuTrigger>
      <DropdownMenuContent side="right" align="end" sideOffset={14} className="max-w-[min(320px,calc(100vw-100px))] min-w-[220px] border-input p-1.5 shadow-[0_8px_24px_rgb(0_0_0/0.5)]">
        <DropdownMenuLabel className="flex items-center gap-2.5 px-2 py-1.5 font-normal">
          <UserAvatar me={me} className="size-8 text-[32px]" initialClassName={initial} />
          <span className="grid min-w-0">
            <span className="truncate font-semibold text-dc-strong">{me.name}</span>
            <span className="text-xs text-muted-foreground">Signed in with Discord</span>
          </span>
        </DropdownMenuLabel>
        <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
        <DropdownMenuCheckboxItem
          checked={notify}
          disabled={update.isPending}
          // Stays open: what changed shows on the item.
          onSelect={(event) => event.preventDefault()}
          onCheckedChange={(checked) => update.mutate({ notifyOffline: checked }, { onError: () => toast.error("Couldn't change that. Try again.") })}
          className="items-start"
        >
          <span className="grid min-w-0">
            <span>Tell me when a bot goes offline</span>
            <span className="text-xs break-words text-muted-foreground">{me.email && !me.emailOff ? `A DM from camel, and an email to ${me.email}` : "A DM from camel"}</span>
          </span>
        </DropdownMenuCheckboxItem>
        {me.email ? (
          <DropdownMenuCheckboxItem
            checked={!me.emailOff}
            disabled={update.isPending}
            onSelect={(event) => event.preventDefault()}
            onCheckedChange={(checked) => update.mutate({ emailOff: !checked }, { onError: () => toast.error("Couldn't change that. Try again.") })}
            className="items-start"
          >
            <span className="grid min-w-0">
              <span>Email me about my bots</span>
              <span className="text-xs break-words text-muted-foreground">{me.email}</span>
            </span>
          </DropdownMenuCheckboxItem>
        ) : null}
        <DropdownMenuSeparator className="mx-0.5 my-1 bg-input" />
        <DropdownMenuItem
          onSelect={() => {
            // The menu and the rail go away: the sign-in page takes focus, not <body>.
            focusSignInNext();
            void signOut();
          }}
          className="gap-2.5"
        >
          <LogOut />
          Sign out
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
