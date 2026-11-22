import { TriangleAlert } from "lucide-react";
import { useEffect, useRef, type Ref } from "react";
import { api } from "@/api";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { Button } from "@/components/ui/button";
import type { FrontDoorSource } from "@shared/front-door";
import { frontDoorVisit } from "@/lib/front-door";
import { CAMELAI_INVITE } from "@/lib/help";
import { PRIVACY_URL, TERMS_URL, TERMS_VERSION } from "@/lib/legal";
import { useI18n } from "@/i18n";
import { LanguagePicker } from "@/i18n/language-picker";

import { T } from "@/i18n";

let focusNext = false;

const legal = "whitespace-nowrap text-dc-link underline underline-offset-2 hover:decoration-2 focus-visible:decoration-2 focus-visible:outline-none";

/** After signing out from the account menu: the sign-in page's button takes focus when it shows, as the menu goes. */
export function focusSignInNext() {
  focusNext = true;
}
/** For a page with a sign-in button of its own: whether it takes the focus now (focusSignInNext), once. */
export function takeSignInFocus(): boolean {
  const take = focusNext;
  focusNext = false;
  return take;
}

/**
 * This page load's front door visit: how it came once its view is counted (lib/front-door.ts), null when it isn't a
 * visit (a reload, or landing there after signing out), undefined until it shows. Decided once a page load, even when
 * React runs effects twice; `signInCounted`: its sign-in is counted once, however many times the button is pressed.
 */
let visit: FrontDoorSource | null | undefined;
let signInCounted = false;

/** How the browser loaded this page (navigate, reload, back_forward), where it says. */
const navigation = () => (performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined)?.type;

/**
 * The Discord-style UI signed out: Camel, Sign in with Discord, under it that signing in agrees to the Terms and
 * Privacy Policy (the button's sign-in says so: the server records it), and the camelAI Discord for questions.
 * `notice`: why the last sign-in didn't finish. `hint`: what signing in opens here (an editor's invite), said plainly.
 * `front`: it's the front door (`/`, the index route), whose views and their sign-ins are counted with how the visit
 * came (api.frontDoor).
 */
export function SignedOut({ notice, hint, front = false }: { notice?: string; hint?: string; front?: boolean }) {
  const { t } = useI18n();
  const signIn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!front || visit !== undefined) return;
    // Before the focus below uses up "just signed out".
    visit = focusNext ? null : frontDoorVisit({ navigation: navigation(), search: window.location.search, referrer: document.referrer, origin: window.location.origin });
    if (visit) api.frontDoor("view", visit);
  }, [front]);
  useEffect(() => {
    if (!front) return;
    // Back to the page as the browser kept it (Back from Discord's sign-in, its code not run again): a retry, whose
    // sign-in counts once more.
    const restored = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      visit = "retry";
      signInCounted = false;
      api.frontDoor("view", visit);
    };
    window.addEventListener("pageshow", restored);
    return () => window.removeEventListener("pageshow", restored);
  }, [front]);
  useEffect(() => {
    if (!focusNext) return;
    focusNext = false;
    signIn.current?.focus();
  }, []);
  return (
    <main className="relative flex min-h-dvh flex-col items-center justify-center gap-3 p-4 text-center">
      <LanguagePicker className="absolute top-4 right-4" />
      <CamelAvatar className="size-18" />
      <h1 className="mt-1 text-2xl font-semibold text-dc-strong"><T source={"Camel"} /></h1>
      <div className="mb-2 grid gap-1">
        <p className="text-muted-foreground">{t("You're signed out.")}</p>
        {hint ? <p className="max-w-sm text-muted-foreground">{hint}</p> : null}
      </div>
      {notice ? (
        <p role="alert" className="flex max-w-sm items-center gap-2 rounded-md border border-warning/25 bg-warning/10 px-2.5 py-2 text-left text-[13px] text-warning">
          <TriangleAlert className="size-4 shrink-0" />
          {notice}
        </p>
      ) : null}
      <DiscordSignIn buttonRef={signIn} onClick={() => {
        if (front && visit && !signInCounted) {
          signInCounted = true;
          api.frontDoor("sign_in", visit);
        }
        api.signIn({ agree: TERMS_VERSION });
      }} />
      <p className="mt-2 text-[13px] text-muted-foreground">
        {t("Questions? Join our")} {" "}
        <a href={CAMELAI_INVITE} target="_blank" rel="noreferrer" className="text-dc-link hover:underline focus-visible:underline focus-visible:outline-none">
           <T source={"camelAI Discord"} /></a>
        .
      </p>
    </main>
  );
}

/**
 * The same sign-in button and Terms agreement on the front door and invite landing. `buttonClassName` and
 * `termsClassName` fit them to another card (a public bot's dashboard: a full-width button); `label`, the button's
 * words there ("Sign in again").
 */
export function DiscordSignIn({ buttonRef, onClick, buttonClassName, termsClassName, label }: { buttonRef?: Ref<HTMLButtonElement>; onClick: () => void; buttonClassName?: string; termsClassName?: string; label?: string }) {
  const { t } = useI18n();
  return <>
    <Button ref={buttonRef} variant="blurple" size="sm" className={buttonClassName ?? "px-3.5"} onClick={onClick}>{label ?? t("Sign in with Discord")}</Button>
    <p className={termsClassName ?? "max-w-sm text-[13px] text-foreground"}>
      {t("By signing in, you agree to our")} {" "}
      <a href={TERMS_URL} target="_blank" rel="noreferrer" className={legal}>{t("Terms")}</a>{" "}
      {t("and")} {" "}<a href={PRIVACY_URL} target="_blank" rel="noreferrer" className={legal}>{t("Privacy Policy")}</a>.
    </p>
  </>;
}
