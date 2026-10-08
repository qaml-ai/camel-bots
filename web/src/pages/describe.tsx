import { Link } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { Me } from "@/api";
import { AppHeader } from "@/components/app-header";
import { DescribeBox } from "./home/describe-box";

export function Describe({ me }: { me: Me }) {
  return (
    <div className="min-h-dvh">
      <AppHeader me={me} />
      <main className="mx-auto max-w-2xl px-4 py-10 sm:px-6 sm:py-16">
        <Link to="/" className="inline-flex items-center gap-1.5 rounded-md text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" />
          Your bots
        </Link>
        <h1 className="mt-6 text-3xl font-semibold tracking-tight sm:text-4xl">What should your bot do?</h1>
        <p className="mt-3 text-muted-foreground">Describe it in plain words. We'll name it, build it, and you can try it right away.</p>
        <DescribeBox className="mt-8" />
      </main>
    </div>
  );
}
