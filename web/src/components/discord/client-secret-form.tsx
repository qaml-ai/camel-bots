import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { Loader2 } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

import {T, useI18n} from "@/i18n";

const small = "h-7 gap-1.5 px-2.5 text-[13px]";
const field = "h-8 w-full rounded-md border border-input bg-dc-field px-2.5 text-sm text-dc-strong outline-none focus:border-brand disabled:text-muted-foreground sm:w-52";

/**
 * Where a person gives their own Discord app's client secret (its Settings row, camel-builder's card, its page from a
 * DM): add our redirect on the app's OAuth2 page, then paste the secret, which goes to camel bots only.
 */
export function ClientSecretForm({ appName, oauthPortalUrl, installRedirectUri, busy, onSecret, submitLabel = "Turn on" }: {
  appName: string;
  oauthPortalUrl: string;
  installRedirectUri: string;
  busy: boolean;
  /** Resolves once it's saved (the field empties then); rejects to keep it for another try. */
  onSecret: (secret: string) => Promise<unknown>;
  submitLabel?: string;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const [secret, setSecret] = useState("");
  const [copied, setCopied] = useState(false);
  const id = useId();
  return (
    <>
      <ol className="grid min-w-0 list-decimal gap-2 pl-5 text-[13px] text-muted-foreground">
        <li>
           <T source={"Open"} />{" "}
          <a className="text-dc-link hover:underline" href={oauthPortalUrl} target="_blank" rel="noreferrer">
            {appName}<T source={"'s page on Discord's developer site"} /><span className="sr-only">  <T source={"(opens in a new tab)"} /></span>
          </a>
           <T source={". Under"} /> <b className="text-foreground"><T source={"Redirects"} /></b><T source={", add this link and save:"} /> <span className="mt-1 flex flex-wrap items-center gap-2">
            <code className="min-w-0 rounded bg-dc-field px-1.5 py-0.5 font-mono text-[12px] break-all text-foreground">{installRedirectUri}</code>
            <Button
              type="button"
              variant="grey"
              className={small}
              onClick={() =>
                void navigator.clipboard.writeText(installRedirectUri).then(
                  () => setCopied(true),
                  () => toast.error(translateText("Couldn't copy: select it and copy it instead")),
                )
              }
            >
              {copied ? translateMessage("Copied") : translateMessage("Copy")}
            </Button>
          </span>
        </li>
        <li>
           <T source={"On the same page, click"} /> <b className="text-foreground"><T source={"Reset Secret"} /></b><T source={", then"} /> <b className="text-foreground"><T source={"Copy"} /></b><T source={", and paste it below."} /> </li>
      </ol>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          if (secret.trim()) void onSecret(secret.trim()).then(() => setSecret(""), () => undefined);
        }}
      >
        <label htmlFor={id} className="sr-only">
           <T source={"Client secret"} /> </label>
        <input id={id} type="password" autoComplete="off" spellCheck={false} placeholder={t("Client secret")} value={secret} onChange={(event) => setSecret(event.target.value)} className={field} />
        <Button type="submit" variant="blurple" className={small} disabled={!secret.trim() || busy}>
          {busy ? <Loader2 className="animate-spin" /> : null}
          {submitLabel}
        </Button>
      </form>
    </>
  );
}
