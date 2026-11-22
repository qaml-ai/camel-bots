import { ArrowRight, Plus, Smile } from "lucide-react";
import type { Bot } from "@/api/types";
import type { BotPageSummary } from "@/api/pages";
import { CamelAvatar } from "@/components/discord/camel-mark";
import { BotPicture } from "@/components/discord/bot-picture";
import { useI18n } from "@/i18n";
import { faceOf } from "@/lib/rail";
import { firstChannel } from "./logic";
import { Marker } from "./parts";

export function Launcher() {
  return <svg aria-hidden width="16" height="16" viewBox="0 0 20 20" fill="currentColor">
    <rect x="2" y="2" width="7" height="7" rx="2.2" /><rect x="11" y="2" width="7" height="7" rx="2.2" />
    <rect x="2" y="11" width="7" height="7" rx="2.2" /><rect x="11" y="11" width="7" height="7" rx="2.2" />
  </svg>;
}

export function AppRow({ bot, sketch, mobile }: { bot: Bot; sketch?: boolean; mobile?: boolean }) {
  const { t } = useI18n();
  return <div className={sketch ? "dk-app hl" : "lrow"}>
    {bot.app ? <BotPicture {...faceOf(bot)} className={sketch ? "size-6 text-[24px]" : "size-5 text-[20px]"} /> : <CamelAvatar className="size-5" />}
    <span className="name">{bot.app?.name ?? "camelBot"}</span><span className="launch">{t("Launch")}</span>
    {sketch && mobile && <Marker small letter="C" />}
  </div>;
}

export function MessageBox({ bot, mobile, sketch }: { bot: Bot; mobile?: boolean; sketch?: boolean }) {
  const { t } = useI18n();
  const launcher = <span className="launcher ring"><Launcher /></span>;
  const marker = sketch && <Marker small letter="B" />;
  return <div className={`msgbox ${mobile ? "only-m" : "only-d"}`}><span className="plus"><Plus size={12} /></span>
    {mobile && <>{launcher}{marker}</>}<span className="ph">{t("Message #{value1}", { value1: firstChannel(bot)?.channelName || t("general") })}</span>
    {!mobile && <>{sketch && <Smile size={18} />}{marker}{launcher}</>}
  </div>;
}

const bar = (width?: string, big = false) => <span className={big ? "bar b" : "bar"} style={{ width }} />;

function Placeholder({ title, mobile }: { title?: string; mobile?: boolean }) {
  return <><div className="act-t">{title}</div><div className="sk-tiles">
    <div className="sk-tile">{bar("38%")}{bar("22%", true)}</div><div className="sk-tile">{bar("30%")}{bar("30%", true)}</div>
  </div><div className="sk-table">{(mobile ? [62, 48] : [62, 48, 36]).map((w, i) =>
    <div className="sk-tr" key={w}><span>{i + 1}</span>{bar(`${w}%`)}{bar()}</div>)}</div></>;
}

export function Preview({ bot, rows }: { bot: Bot; rows: BotPageSummary[] }) {
  const { t } = useI18n();
  const groups = [
    { label: t("For everyone"), pages: rows.filter(row => (row.access ?? "member") === "member") },
    { label: t("For admins"), pages: rows.filter(row => row.access === "guildAdmin") },
    { label: t("Only you"), pages: rows.filter(row => row.access === "owner") },
  ];
  const pages = groups.flatMap(group => group.pages).slice(0, 3);
  const title = (row: BotPageSummary) => row.generated ? t("Settings") : row.title;
  const identity = (mobile = false) => <><BotPicture {...faceOf(bot)} className={mobile ? "size-4 text-[16px]" : "size-5 text-[20px]"} />
    <span className="name">{bot.app?.name ?? bot.name}</span><span className="appb">{t("APP")}</span></>;
  const app = <div className="lpop"><AppRow bot={bot} /></div>;
  return <div className="scene" aria-hidden>
    <div className="pv only-d"><div className="win chan">
      <div className="chan-h"><i>#</i>{firstChannel(bot)?.channelName || t("general")}</div>
      <div className="chan-body">{[[34, 78], [26, 58]].map(([a, b]) =>
        <div className="mrow" key={a}><span className="d" /><span className="ls">{bar(`${a}%`)}{bar(`${b}%`)}</span></div>)}{app}</div>
      <MessageBox bot={bot} />
    </div><span className="arrow"><ArrowRight size={20} /></span>
    <div className="win act"><div className="act-side"><div className="act-id">{identity()}</div>
      {groups.map(group => group.pages.some(p => pages.includes(p)) && <div key={group.label}><div className="act-sec">{group.label}</div>
        {group.pages.filter(p => pages.includes(p)).map(row => <div className={`act-nav ${row === pages[0] ? "sel" : ""}`} key={row.id}>{title(row)}</div>)}</div>)}
    </div><div className="act-main"><Placeholder title={title(pages[0])} /></div></div></div>
    <div className="pv-m only-m"><div className="win act-m"><div className="am-head">{identity(true)}</div>
      <div className="am-tabs">{pages.map((row, i) => <span className={i === 0 ? "sel" : ""} key={row.id}>{title(row)}</span>)}</div>
      <div className="am-body"><Placeholder title={title(pages[0])} mobile /></div></div>
      <div className="under">{app}<MessageBox bot={bot} mobile /></div>
    </div>
  </div>;
}
