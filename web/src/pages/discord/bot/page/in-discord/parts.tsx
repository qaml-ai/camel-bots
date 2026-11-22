import { useApp } from "@/api/queries";
import { mappingFor, redirectFor } from "./logic";
import { ArrowUpRight, Check, ChevronLeft, X } from "lucide-react";
import type { ReactNode } from "react";
import type { Bot } from "@/api/types";
import { BotPicture } from "@/components/discord/bot-picture";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { faceOf } from "@/lib/rail";
import { useI18n } from "@/i18n";
import type { Status, Step } from "./logic";
import "./in-discord.css";

export function External({ href, children, tone = "blurple", onClick }: { href: string; children: ReactNode; tone?: string; onClick?: () => void }) {
  return <a className={`btn ${tone}`} href={href} target="_blank" rel="noreferrer" onClick={onClick}>{children}<ArrowUpRight aria-hidden /></a>;
}

export function Bars({ statuses, step, mini }: { statuses: Status[]; step?: Step; mini?: boolean }) {
  return <div aria-hidden className={mini ? "minibar" : "prog"}>{statuses.map((s, i) =>
    <i key={i} className={s === "checked" ? "ok" : s === "marked" ? "pass" : i + 1 === step ? "cur" : ""} />)}</div>;
}

export function Tick() {
  return <span aria-hidden className="okdisc"><Check size={14} strokeWidth={3} /></span>;
}

export function Marker({ letter, small, done }: { letter: string; small?: boolean; done?: boolean }) {
  return <span aria-hidden className={`mk ${small ? "sm" : ""} ${done ? "ok" : ""}`}>{done ? <Check size={12} /> : letter}</span>;
}

export function Line({ letter, done, children }: { letter: string; done?: boolean; children: ReactNode }) {
  return <li><Marker letter={letter} done={done} /><div className="txt">{children}</div></li>;
}

export function Window({ bot, title, description, progress, onBack, onClose, footer, children, finished, bodyKey }: {
  bot: Bot; title: string; description: string; progress?: ReactNode; onBack?: () => void;
  onClose: () => void; footer: ReactNode; children: ReactNode; finished?: boolean; bodyKey?: Step;
}) {
  const { t } = useI18n();
  const close = <DialogClose asChild><button type="button" className="xbtn" aria-label={t("Close")}><X size={20} /></button></DialogClose>;
  return <Dialog open onOpenChange={open => { if (!open) onClose(); }}>
    <DialogContent className={`in-discord modal ${!progress || finished ? "narrow" : ""}`} showCloseButton={false}>
      <div className="mh">
        <div className="sheet-top">{onBack ? <button type="button" className="back" onClick={onBack}><ChevronLeft size={20} />{t("Back")}</button> : <span />}{close}</div>
        {finished ? <div className="finish-close">{close}</div> : <div className="mh-top">
          <BotPicture {...faceOf(bot)} className="size-10 text-[40px]" />
          <div><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></div>{close}
        </div>}
        {progress}
      </div>
      {finished ? <div className="fin"><span className="big"><Check size={28} /></span><DialogTitle>{title}</DialogTitle><DialogDescription>{description}</DialogDescription></div>
        : <div className="mb" key={bodyKey}>{children}</div>}
      <div className="mf">{onBack && <button type="button" className="linkbtn desk" onClick={onBack}>{t("Back")}</button>}{footer}</div>
    </DialogContent>
  </Dialog>;
}

/** The redirect and URL mapping to give Discord, from the app as the server describes it (`enabled`: its owner). */
export function useSetupLinks(appId: string, enabled = true) {
  const redirect = redirectFor(useApp(enabled ? appId : null).data?.installRedirectUri);
  return { redirect, mapping: mappingFor(redirect) };
}
