import { CircleAlert, Info, Loader2, LockKeyhole, TriangleAlert } from "lucide-react";
import { useId, useRef, useState, type Ref } from "react";
import { ApiError } from "@/api/types";
import { Markdown } from "@/components/markdown";
import { formatMessage, useI18n } from "@/i18n";
import { errorText } from "@/lib/errors";
import { classifySecret } from "./logic";
import "./in-discord.css";

type Result = "idle" | "client-id" | "token" | "invalid" | "refused" | "offline" | "error";

export function SecretBox({ appName, onSecret, busy, onClientId, ref }: {
  appName: string; onSecret: (secret: string) => Promise<unknown>; busy?: boolean;
  onClientId?: (caught: boolean) => void;
  ref?: Ref<HTMLFormElement>;
}) {
  const { t } = useI18n();
  const id = useId();
  const [value, setValue] = useState("");
  const [result, setResult] = useState<Result>("idle");
  const [pending, setPending] = useState(false);
  // Any other refusal, in the server's words (a request that expired, say); a retry only where one can help.
  const [other, setOther] = useState<{ text: string; retry: boolean } | null>(null);
  const sending = useRef(false);
  const change = (next: Result) => { setResult(next); onClientId?.(next === "client-id"); };
  const submit = async (raw: string) => {
    const secret = raw.trim();
    if (sending.current || busy || !secret) return;
    const kind = classifySecret(secret);
    if (kind !== "secret") {
      // A bot token is never kept, even in the box: the warning says where the Client Secret is instead.
      if (kind === "token") setValue("");
      change(kind);
      return;
    }
    sending.current = true;
    setPending(true);
    change("idle");
    try {
      await onSecret(secret);
      setValue("");
    } catch (error) {
      if (error instanceof ApiError && error.code === "invalid_secret") change("refused");
      else if (error instanceof TypeError || (error instanceof ApiError && (error.code === "discord" || [502, 503].includes(error.status)))) change("offline");
      else {
        setOther(error instanceof ApiError ? { text: errorText(error), retry: error.status >= 500 } : null);
        change("error");
      }
    } finally {
      sending.current = false;
      setPending(false);
    }
  };
  const vars = { App: appName };
  const messages: Record<Result, string> = {
    idle: t("Only camelBots keeps it. We check it with Discord as soon as you paste."),
    "client-id": t("That's {App}'s **Client ID**, the number on the left. We need the **Client Secret** beside it. Press **Reset Secret**, then copy the new one."),
    token: t("That's {App}'s bot token, from the **Bot** page. We need the **Client Secret** on the **OAuth2** page."),
    invalid: t("That doesn't look like a Client Secret. Copy it again from the OAuth2 page."),
    refused: t("Discord didn't accept that secret. It may be an old one. Press **Reset Secret** again and paste the new one. Also check the page says {App} at the top."),
    offline: t("We couldn't reach Discord to check it. Your paste is still here. Try again in a moment."),
    error: t("Couldn't check. Try again."),
  };
  const tone = result === "client-id" || result === "token" ? "warn" : result === "invalid" || result === "refused" ? "bad" : "";
  const Icon = tone === "warn" ? TriangleAlert : tone === "bad" ? CircleAlert : Info;
  const retry = result === "offline" || (result === "error" && other?.retry !== false);
  const locked = pending || busy;
  return <form ref={ref} className="in-discord secret-form" onSubmit={e => { e.preventDefault(); void submit(value); }}>
    <label className="flab" htmlFor={id}>{t("{App}'s Client Secret", vars)}</label>
    <div className={`secret ${tone}`}><LockKeyhole size={16} className="lock" aria-hidden />
      <input id={id} type={result === "client-id" && /^\d{17,20}$/.test(value) ? "text" : "password"}
        autoComplete="off" autoCapitalize="none" spellCheck={false} value={value} readOnly={locked} aria-busy={locked}
        aria-invalid={!!tone} aria-describedby={`${id}-hint`} placeholder={t("Paste the Client Secret")}
        onChange={e => { setValue(e.target.value); change("idle"); }}
        onPaste={e => { e.preventDefault(); const pasted = e.clipboardData.getData("text").trim(); setValue(pasted); change("idle"); void submit(pasted); }} />
      <button className={`btn ${value.trim() && (retry || result === "idle") ? "blurple" : "grey"}`} type="submit" disabled={!value.trim() || locked || (!!tone && !retry)}>
        {locked && <Loader2 className="animate-spin" />}{retry ? t("Try again") : t("Save")}
      </button>
    </div>
    <div id={`${id}-hint`} role={result === "idle" ? undefined : "alert"} className={result === "idle" ? "hint" : `say ${tone || "offline"}`}>
      {result !== "idle" && <Icon size={16} aria-hidden />}<span>{result === "error" && other
        ? other.text : <Markdown text={messages[result]} plain={text => formatMessage(text, vars)} />}</span>
    </div>
  </form>;
}
