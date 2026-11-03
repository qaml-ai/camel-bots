import type { Bot, DiscordApp } from "@/api";
import { CopyButton } from "@/components/discord/copy-button";

import {T, useI18n} from "@/i18n";

/** `onOpen`: its server invite link was followed, here (not copied for someone else). */
export function InviteLink({ bot, app, onOpen }: { bot: Pick<Bot, "name" | "app">; app: DiscordApp | undefined; onOpen?: (() => void) | undefined }) {
  const { t } = useI18n();
  if (!bot.app || bot.app.status !== "ready" || app?.id !== bot.app.id || app.status !== "ready" || !app.installUrl) return null;
  return (
    <div className="grid gap-2 border-t px-4 py-3.5 text-sm">
      <b className="font-semibold text-dc-strong"><T source={"Invite link"} /></b>
      <p className="text-[13px] text-muted-foreground"><T source={"Anyone with this link can add"} /> {bot.app.name}  <T source={"to a server they manage."} /></p>
      <div className="flex items-center gap-3">
        <a href={app.installUrl} target="_blank" rel="noreferrer" onClick={onOpen} className="min-w-0 flex-1 break-all text-dc-link hover:underline">{app.installUrl}</a>
        <CopyButton text={app.installUrl} label={t("invite link")} />
      </div>
      <p className="text-[13px] text-muted-foreground"><T source={"After you add it, come back to this tab."} /></p>
      {app.userInstallUrl && (
        <>
          <b className="mt-2 font-semibold text-dc-strong"><T source={"Add to my apps"} /></b>
          <p className="text-[13px] text-muted-foreground"><T source={"Anyone with this link can add"} /> {bot.app.name}  <T source={"to their own Discord account and use its commands in any server or DM."} /></p>
          <div className="flex items-center gap-3">
            <a href={app.userInstallUrl} target="_blank" rel="noreferrer" className="min-w-0 flex-1 break-all text-dc-link hover:underline">{app.userInstallUrl}</a>
            <CopyButton text={app.userInstallUrl} label={t("Add to my apps link")} />
          </div>
        </>
      )}
    </div>
  );
}
