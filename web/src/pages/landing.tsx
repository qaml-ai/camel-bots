import { Button } from "@/components/ui/button";
import { api } from "@/api";
import { BotAvatar } from "@/components/bot-avatar";
import { DiscordIcon } from "@/components/discord-icon";
import { Logo } from "@/components/logo";
import { EXAMPLES } from "@/lib/examples";
import { Markdown } from "@/components/markdown";

export function Landing() {
  return (
    <div className="relative flex min-h-dvh flex-col overflow-hidden">
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[520px] bg-[radial-gradient(ellipse_at_top,var(--brand-soft),transparent_65%)] opacity-80" />
      <header className="relative mx-auto flex h-16 w-full max-w-5xl items-center px-4 sm:px-6">
        <Logo />
      </header>
      <main className="relative mx-auto flex w-full max-w-5xl flex-1 flex-col items-center px-4 pt-14 pb-16 text-center sm:px-6 sm:pt-24">
        <h1 className="max-w-2xl text-4xl font-semibold tracking-tight text-balance sm:text-5xl">
          Describe a Discord bot.
          <br />
          <span className="text-brand">It's in your server in a minute.</span>
        </h1>
        <Button size="lg" onClick={() => api.signIn()} className="mt-9 h-12 gap-2.5 rounded-xl bg-brand px-6 text-base text-brand-foreground shadow-lg shadow-brand/25 hover:bg-brand/90">
          <DiscordIcon className="size-5" />
          Sign in with Discord
        </Button>
        <ul aria-label="Examples" className="mt-16 grid w-full gap-3 text-left sm:mt-20 sm:grid-cols-3">
          {EXAMPLES.map((example) => (
            <li key={example.name} className="rounded-2xl border bg-card p-4 shadow-sm">
              <p className="text-sm text-muted-foreground">“{example.prompt}”</p>
              <div className="mt-4 flex gap-2.5">
                <BotAvatar emoji={example.emoji} size="sm" className="rounded-full" />
                <div className="min-w-0 text-sm">
                  <div className="flex items-baseline gap-1.5">
                    <span className="font-medium">{example.name}</span>
                    <span className="rounded bg-brand px-1 text-[10px] font-semibold text-brand-foreground">APP</span>
                  </div>
                  <div className="text-xs text-muted-foreground">{example.command}</div>
                  <div className="mt-0.5 [&_strong]:font-semibold">
                    <Markdown text={example.reply} />
                  </div>
                </div>
              </div>
            </li>
          ))}
        </ul>
      </main>
    </div>
  );
}
