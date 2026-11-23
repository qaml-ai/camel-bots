import { useI18n as useMessageTranslation } from "@/i18n";
import { useNavigate } from "@tanstack/react-router";
import { Check } from "lucide-react";
import { useState } from "react";
import { announceMockAdd, mockAdd, mockApi, mockInstall, mockSignedIn } from "@/api/mock";
import { mockInstallApp } from "@/api/mock/apps";
import { GUILDS } from "@/api/mock/db";
import { ALL_CHANNELS } from "@/lib/binding";
import { Button } from "@/components/ui/button";
import { DiscordIcon } from "@/components/discord-icon";
import { SelectField, SelectList, SelectOption, SelectRoot } from "@/components/discord/controls";

import {T, useI18n} from "@/i18n";

/**
 * The page's server picker, as Discord's install screen draws it: its own dark field and list (this page keeps
 * Discord's colours whatever the app's theme), "Select a server" until one is picked.
 */
function ServerSelect({ id, value, servers, disabled, onChange }: {
  id?: string; value: string; servers: ReadonlyArray<{ id: string; name: string }>; disabled?: boolean; onChange: (next: string) => void;
}) {
  const { t } = useI18n();
  const chosen = servers.find((server) => server.id === value);
  return (
    <SelectRoot value={value} onChange={onChange} disabled={disabled}>
      <SelectField id={id} aria-label={t("Server")} empty={!chosen} className="border-[#1e1f22] bg-[#1e1f22] text-[#dbdee1] [&_.dc-select-arrow]:text-[#b5bac1] [&_.dc-select-empty]:text-[#949ba4]">
        {chosen?.name ?? t("Select a server")}
      </SelectField>
      <SelectList size="md" className="border-[#1e1f22] bg-[#2b2d31] text-[#dbdee1] [--accent:#35373c] [--dc-strong:#f2f3f5] [--foreground:#dbdee1] [--brand:#5865f2]">
        {servers.map((server) => <SelectOption key={server.id} value={server.id} size="md">{server.name}</SelectOption>)}
      </SelectList>
    </SelectRoot>
  );
}

/**
 * Mock mode only: stands in for Discord's "Add app to server" page, which picks the server (nothing preselected unless
 * the link names one), then does what the install callback does and redirects back like it would: to the bot's page to
 * pick its channel, or (a voice bot that needs none) into every channel.
 */
export function MockDiscordInstall({ botId, guildId, testSettings }: { botId: string; guildId?: string; testSettings?: string[] }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const navigate = useNavigate();
  const servers = GUILDS.filter((candidate) => candidate.canManage);
  const [chosen, setChosen] = useState(guildId ?? "");
  const [busy, setBusy] = useState(false);
  const guild = GUILDS.find((candidate) => candidate.id === chosen);
  return (
    <div className="grid min-h-dvh place-items-center bg-[#313338] p-4 text-[#dbdee1]">
      <div className="w-full max-w-sm rounded-lg bg-[#2b2d31] p-6 shadow-2xl">
        <div className="flex items-center gap-2 text-xs text-[#949ba4]">
          <DiscordIcon className="size-4" />  <T source={"Discord (pretend, mock mode)"} /></div>
        <h1 className="mt-4 text-lg font-semibold text-white"><T source={"Add camel bots to"} /> {guild?.name ?? translateMessage("your server")}?</h1>
        <label htmlFor="install-server" className="mt-4 mb-2 block text-xs font-semibold uppercase text-[#b5bac1]">
          <T source={"Add to server"} /></label>
        <ServerSelect id="install-server" value={chosen} servers={servers} disabled={!!guildId} onChange={setChosen} />
        <ul className="mt-4 space-y-2 text-sm">
          {["Use slash commands", "Send messages", "Read messages in the channels you pick"].map((item) => (
            <li key={item} className="flex gap-2"><Check className="size-4 text-[#23a55a]" />{t(item)}</li>
          ))}
        </ul>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="ghost" className="text-white hover:bg-white/10 hover:text-white" onClick={() => navigate({ to: "/bots/$botId", params: { botId }, search: { installError: "The install was cancelled." } })}><T source={"Cancel"} /></Button>
          <Button
            className="bg-[#5865f2] text-white hover:bg-[#4752c4]"
            disabled={!chosen || busy}
            onClick={async () => {
              setBusy(true);
              // Back to the bot's page as Discord's redirect would: a page load, signed in as in this browser.
              const back = (search: Record<string, string>) => window.location.assign(`/bots/${encodeURIComponent(botId)}?${new URLSearchParams(search)}`);
              // The tab that opened this one hears it first (this tab's mock may not have the bot: a page of its own).
              announceMockAdd(botId, chosen);
              mockSignedIn();
              mockInstall(chosen, botId);
              // A voice bot that reads no channel goes in every channel; anything else picks its channel on its page.
              if ((await mockApi.nextSteps(botId)).needsChannel) return back({ installed: "1", guildId: chosen });
              try {
                // Opened in a tab of its own (from a card in the chat), its mock is that tab's: the bind tells the chat's tab.
                // How the test settings its link carried went: on the way back, as the server's redirect says it.
                const copied = await mockAdd(botId, chosen, ALL_CHANNELS, { auto: true, testSettings });
                back({ added: "1", guildId: chosen, allChannels: "1", ...copied });
              } catch (error) {
                back({ installed: "1", guildId: chosen, installError: (error as Error).message });
              }
            }}
          >
             <T source={"Authorize"} /></Button>
        </div>
      </div>
    </div>
  );
}

/**
 * Mock mode only: Discord's screen that adds camelBot alone to a server (no bot, no channel), opened in a new tab from
 * the test channel's server picker. The tab that opened it hears it (announceMockAdd), as the server would know.
 */
export function MockDiscordCamelInstall({ guildId }: { guildId: string }) {
  const { t } = useI18n();
  const [added, setAdded] = useState(false);
  const guild = GUILDS.find((candidate) => candidate.id === guildId);
  const server = guild?.name ?? t("your server");
  return (
    <div className="grid min-h-dvh place-items-center bg-[#313338] p-4 text-[#dbdee1]">
      <div className="w-full max-w-sm rounded-lg bg-[#2b2d31] p-6 shadow-2xl">
        <div className="flex items-center gap-2 text-xs text-[#949ba4]">
          <DiscordIcon className="size-4" /> <T source={"Discord (pretend, mock mode)"} />
        </div>
        {added ? (
          <h1 className="mt-4 text-lg font-semibold text-white">{t("camelBot was added to {server}. You can close this tab.", { server })}</h1>
        ) : (
          <>
            <h1 className="mt-4 text-lg font-semibold text-white">{t("Add camelBot to {server}?", { server })}</h1>
            <div className="mt-6 flex justify-end gap-2">
              <Button
                className="bg-[#5865f2] text-white hover:bg-[#4752c4]"
                onClick={() => {
                  mockSignedIn();
                  mockInstall(guildId);
                  announceMockAdd(undefined, guildId);
                  setAdded(true);
                  window.close();
                }}
              >
                <T source={"Authorize"} />
              </Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** Mock mode only: Discord's "Add app" page for the user's own app, opened in a new tab. */
export function MockDiscordAppInstall({ appId, name, guildId }: { appId: string; name: string; guildId?: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const [chosen, setChosen] = useState(guildId ?? GUILDS.find((guild) => guild.canManage)?.id ?? "");
  const [added, setAdded] = useState(false);
  const guild = GUILDS.find((candidate) => candidate.id === chosen);
  return (
    <div className="grid min-h-dvh place-items-center bg-[#313338] p-4 text-[#dbdee1]">
      <div className="w-full max-w-sm rounded-lg bg-[#2b2d31] p-6 shadow-2xl">
        <div className="flex items-center gap-2 text-xs text-[#949ba4]">
          <DiscordIcon className="size-4" />  <T source={"Discord (pretend, mock mode)"} /></div>
        {added ? (
          <h1 className="mt-4 text-lg font-semibold text-white">{name}  <T source={"was added to"} /> {guild?.name}<T source={". You can close this tab."} /></h1>
        ) : (
          <>
            <h1 className="mt-4 text-lg font-semibold text-white"><T source={"Add"} /> {name}  <T source={"to a server"} /></h1>
            {guildId ? null : (
              <div className="mt-4"><ServerSelect value={chosen} servers={GUILDS.filter((candidate) => candidate.canManage)} onChange={setChosen} /></div>
            )}
            <p className="mt-2 text-sm">{guild ? translateMessage("Server: {value1}", { value1: guild.name }) : ""}</p>
            <div className="mt-6 flex justify-end gap-2">
              <Button
                className="bg-[#5865f2] text-white hover:bg-[#4752c4]"
                onClick={() => {
                  mockInstallApp(appId, chosen);
                  setAdded(true);
                  window.close();
                }}
              >
                 <T source={"Authorize"} /></Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
