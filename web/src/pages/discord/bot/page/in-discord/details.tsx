import { ChevronRight } from "lucide-react";
import type { Bot } from "@/api/types";
import { Markdown } from "@/components/markdown";
import { useI18n } from "@/i18n";
import { portal, type OwnApp, type Setup, type Step } from "./logic";
import { useSetupLinks } from "./parts";
import { External, Tick, Window } from "./parts";

export function SetupDetails({ bot, app, owner, onStep, onClose }: {
  bot: Bot; app: OwnApp; owner: boolean; onStep: (setup: Setup) => void; onClose: () => void;
}) {
  const { t } = useI18n();
  const { mapping, redirect: redirectUri } = useSetupLinks(app.id, owner);
  const redirect = app.activity?.redirect;
  // Only ours is ticked: another redirect (or none) still lets it open, but Add to Discord then takes more than one screen.
  // The owner gets Add beside it, as Replace beside the secret: both open step 3.
  const addRedirect = owner && (redirect === "other" || redirect === "none");
  const rows: [Step, string, string, boolean][] = [
    [1, t("camelBots' link"), mapping, true], [2, t("Activities"), t("On"), true],
    [3, t("Redirect"), redirect === "ours" ? redirectUri.replace("https://", "") : redirect === "other" ? t("Discord has another link. Add camelBots' too.") : redirect === "none" ? t("Not added yet.") : t("Unknown"), redirect === "ours"],
    [3, t("Client Secret"), t("Saved. Discord accepted it."), true], [4, t("Opened in Discord"), t("It opened once, so it works."), true],
  ];
  return <Window bot={bot} title={t("Setup details")} description={owner
    ? t("How {bot}'s dashboard opens in Discord, as {App}. Press a row to see its step again.", { bot: bot.name, App: app.name })
    : t("How {bot}'s dashboard opens in Discord, as {App}.", { bot: bot.name, App: app.name })} onClose={onClose}
    footer={<><External href={portal(app.id)} tone="tile">{t("Open Developer Portal")}</External><button className="btn blurple" onClick={onClose}>{t("Done")}</button></>}>
    <div className="dl">{rows.map(([step, label, value, ok], i) => <div className="dl-entry" key={label}>
      <button type="button" className="dl-row" disabled={!owner} onClick={() => onStep({ step })}>{ok ? <Tick /> : <span aria-hidden className="dl-dash" />}<span className="k">{label}</span><span className="v">{value}</span>
        {owner && <ChevronRight className="go" size={16} />}</button>
      {addRedirect && i === 2 && <button type="button" className="replace" onClick={() => onStep({ step })}>{t("Add")}</button>}
      {owner && i === 3 && <button type="button" className="replace" onClick={() => onStep({ step, replace: true })}>{t("Replace")}</button>}
    </div>)}</div>
    <div className="dnote"><p>{t("This Client Secret also lets people add {App} to a server in one step. If you remove it in Settings, the dashboard stops opening in Discord too.", { App: app.name })}</p>
      <p><Markdown text={t("To turn it off, turn off **Enable Activities** in the Developer Portal.")} /></p></div>
  </Window>;
}
