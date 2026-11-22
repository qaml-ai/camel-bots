import { Check, Eye } from "lucide-react";
import type { ReactNode } from "react";
import type { Bot } from "@/api/types";
import { translate, useI18n } from "@/i18n";
import { firstChannel, type OwnApp } from "./logic";
import { useSetupLinks } from "./parts";
import { Marker } from "./parts";
import { AppRow, MessageBox } from "./preview";

function Sketch({ caption, children }: { caption: string; children: ReactNode }) {
  return <figure className="pkw"><div aria-hidden className="pk">{children}</div><figcaption className="pk-cap"><Eye size={14} />{caption}</figcaption></figure>;
}

function Ring({ letter, done, children }: { letter: string; done?: boolean; children: ReactNode }) {
  return <div className="mkwrap">{children}<Marker small letter={letter} done={done} /></div>;
}

// The sketch reproduces the English labels on Discord's portal.
const label = (source: string) => translate(source, {}, "en");

function Unsaved({ letter }: { letter: string }) {
  return <Ring letter={letter}><div className="unsaved"><span className="ph" /><span className="sp" /><span className="reset">{label("Reset")}</span><span className="save hlbox">{label("Save Changes")}</span></div></Ring>;
}

export function PortalSketch({ step, app, caughtId, hasSecret }: { step: 1 | 2 | 3; app: OwnApp; caughtId?: boolean; hasSecret?: boolean }) {
  const { t } = useI18n();
  const { mapping, redirect: redirectUri } = useSetupLinks(app.id);
  const settings = label("Settings"), activities = label("Activities"), mappings = t("URL Mappings"), oauth = t("OAuth2");
  const target = step === 1 ? mappings : step === 2 ? settings : oauth;
  const redirectDone = app.activity?.redirect === "ours";
  const ring = step !== 3 || !redirectDone;
  const menu = [t("General Information"), t("Installation"), oauth, label("Bot")];
  if (step !== 3) menu.push(activities, settings, mappings, t("Art Assets"));
  return <Sketch caption={t("Sketch of Discord's page")}>
    <div className="pk-bar"><div className="pk-path">{app.name}<i>›</i>{step !== 3 && <>{activities}<i>›</i></>}
      <span className="crumb"><b className={ring ? "hlbox-m" : ""}>{target}</b>{ring && <span className="only-m"><Marker letter="A" small /></span>}</span>
    </div></div>
    <div className="pk-body"><div className="pk-menu">{menu.map(item =>
      <span key={item} className={item === activities ? "h" : item === target && ring ? "hl" : ""}>{item}{item === target && ring && <Marker small letter="A" />}</span>)}</div>
      <div className="pk-main">
        {step === 1 && <><div className="pk-h">{mappings}</div><div className="pk-table">
          <div className="pk-tr pk-lab"><span>{t("PREFIX")}</span><span>{t("TARGET")}</span></div>
          <div className="pk-tr"><span className="pk-in">/</span><Ring letter="B"><span className="pk-in hlbox">{mapping}</span></Ring></div>
        </div><Unsaved letter="C" /></>}
        {step === 2 && <><div className="pk-h">{settings}</div>
          <Ring letter="B"><div className="pk-row hlbox"><span className="cb"><Check size={10} /></span><span>{t("Enable Activities")}</span></div></Ring>
          <Ring letter="B"><div className="pk-dlg"><span>{t("Enable Activities?")}</span><span className="pbtn hl !bg-[#5865f2]">{label("Confirm")}</span></div></Ring>
          <Ring letter="C"><div className="plats hlbox"><span><span className="cb"><Check size={10} /></span>{t("Web")}</span><span><span className="cb off" />{t("iOS")}</span><span><span className="cb off" />{t("Android")}</span></div></Ring>
          <Unsaved letter="B" /></>}
        {step === 3 && <><div className="pk-cred">
          <div className={`pk-c ${caughtId ? "warn" : "dim"}`}>{!hasSecret && <span className={`pin ${caughtId ? "warnp" : "no"}`}>{caughtId ? t("You copied this") : t("Not this one")}</span>}
            <span className="pk-lab">{t("Client ID")}</span><span className="val">{app.id}</span><span className="pbtn">{label("Copy")}</span></div>
          <div className="pk-c">{!hasSecret && <span className="pin yes">{t("This one")}</span>}<span className="pk-lab">{t("Client Secret")}</span><span className="val tracking-[1px]">••••••••••••</span>
            <Ring letter="B" done={hasSecret}><span className={`pbtn ${hasSecret ? "" : "hl"}`}>{label("Reset Secret")}</span></Ring></div>
        </div><div className="cred-redirect"><span className="pk-lab">{label("Redirects")}</span><div className="pk-redir"><Ring letter="A" done={redirectDone}><span className={`pk-in ${redirectDone ? "" : "hlbox"}`}>{redirectUri}</span></Ring></div></div></>}
      </div></div>
  </Sketch>;
}

export function DiscordSketch({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  return <Sketch caption={t("Sketch of Discord")}><div className="pk-bar"><div className="pk-path"><i>#</i><b>{firstChannel(bot)?.channelName || t("general")}</b></div></div>
    <div className="dk-body"><div className="mkwrap only-d"><Marker small letter="C" /><div className="dk-pop"><AppRow bot={bot} sketch />
      <div className="dk-app opacity-40"><span className="size-6 rounded-full bg-[#2e2e34]" /><span className="bar w-[70px]" /></div></div></div>
      <div className="dk-pop only-m"><AppRow bot={bot} sketch mobile /></div><MessageBox bot={bot} sketch /><MessageBox bot={bot} sketch mobile />
    </div></Sketch>;
}
