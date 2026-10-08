import type { ReactNode } from "react";
import type { Me } from "@/api";
import { Logo } from "./logo";
import { UserMenu } from "./user-menu";

export function AppHeader({ me, children }: { me: Me; children?: ReactNode }) {
  return (
    <header className="sticky top-0 z-30 border-b bg-background/80 backdrop-blur supports-[backdrop-filter]:bg-background/70">
      <div className="mx-auto flex h-14 max-w-5xl items-center gap-3 px-4 sm:px-6">
        <Logo />
        <div className="flex-1" />
        {children}
        <UserMenu me={me} />
      </div>
    </header>
  );
}
