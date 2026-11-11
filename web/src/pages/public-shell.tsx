import type { ReactNode } from "react";
import { useI18n } from "@/i18n";

/**
 * A bot's public pages' strip with the mark, and their footer, around a card (`/b/<code>/dashboard`). Small and on its
 * own, so the router can show it while the page's own code loads: never a blank screen.
 */
export function PublicShell({ code, children }: { code: string; children: ReactNode }) {
  const { t } = useI18n();
  const make = `/b/${encodeURIComponent(code)}/make`;
  return (
    <div className="ab-page">
      <header className="ab-top">
        <a className="ab-mark ab-focus" href={make}>camelAI</a>
      </header>
      <div className="flex flex-[1_0_auto] flex-col">{children}</div>
      <footer className="ab-foot">
        <p className="ab-made">{t("Made with camelAI.")} <a className="ab-link ab-focus" href={make}>{t("Build your own bot.")}</a></p>
      </footer>
    </div>
  );
}

/** The bot's card while what it shows is on its way: its shape, quiet, so nothing jumps when it comes. */
export function GateLoading() {
  const { t } = useI18n();
  return (
    <main className="ab-gate-wrap" aria-busy="true">
      <span className="sr-only">{t("Loading…")}</span>
      <section aria-hidden className="ab-card ab-gate">
        <div className="ab-gate-banner" style={{ backgroundColor: "var(--dc-tile)", backgroundImage: "none" }} />
        <span className="ab-gate-pic" />
        <span className="ab-skel mt-[14px] block h-[30px] w-32" />
        <span className="ab-skel mt-6 block h-5 w-64 max-w-full" />
        <span className="ab-skel mt-6 block h-11 w-full" />
      </section>
    </main>
  );
}

/** The strip around the card's shape: while the page's code, who is signed in, or their servers are on their way. */
export function PublicLoading({ code }: { code: string }) {
  return <PublicShell code={code}><GateLoading /></PublicShell>;
}
