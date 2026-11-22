import { Markdown } from "@/components/markdown";
import { useI18n } from "@/i18n";
import { CopyField } from "@/pages/discord/bot/page/in-discord/copy-field";
import { SecretBox } from "@/pages/discord/bot/page/in-discord/secret-box";

/**
 * Where a person gives their own Discord app's client secret (its Settings row, camel-builder's card, its page from a
 * DM): add our redirect on the app's OAuth2 page, then paste the secret, which goes to camel bots only.
 */
export function ClientSecretForm({ appName, oauthPortalUrl, installRedirectUri, busy, onSecret }: {
  appName: string;
  oauthPortalUrl: string;
  installRedirectUri: string;
  busy: boolean;
  /** Resolves once it's saved (the field empties then); rejects to keep it for another try. */
  onSecret: (secret: string) => Promise<unknown>;
}) {
  const { t } = useI18n();
  const first = t("Open {oauthPage}. Under **Redirects**, add this link, then press **Save Changes**.");
  return (
    <>
      <ol className="grid min-w-0 list-decimal gap-2 pl-5 text-[13px] text-muted-foreground [&_strong]:text-foreground">
        <li>
          {first.split(/(\{oauthPage\})/).map((part, index) => part === "{oauthPage}" ? (
            <a key={index} className="text-dc-link hover:underline" href={oauthPortalUrl} target="_blank" rel="noreferrer">
              {t("{App}'s OAuth2 page", { App: appName })}<span className="sr-only"> {t("(opens in a new tab)")}</span>
            </a>
          ) : <Markdown key={index} text={part} />)}
          <div className="in-discord mt-1">
            <CopyField value={installRedirectUri} failure={t("Couldn't copy. Select it and copy it yourself.")} />
          </div>
        </li>
        <li><Markdown text={t("On the same page, under **Client Secret**, press **Reset Secret** and confirm. Copy the new secret and paste it below.")} /></li>
      </ol>
      <SecretBox appName={appName} busy={busy} onSecret={onSecret} />
    </>
  );
}
