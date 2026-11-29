import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { KeyRound, Lock, Plus, Trash2, TriangleAlert } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { toast } from "sonner";
import { api, type Bot, type BotSecret, type BotSecrets } from "@/api";
import { errorText, keys, useBotSecretsAs } from "@/api/queries";
import { Checkbox, fieldLabel } from "@/components/discord/controls";
import { Button } from "@/components/ui/button";
import { Tip } from "@/components/ui/tooltip";
import { normalizeSecretHosts, unboundSecret } from "@shared/secret-hosts";
import { secretName } from "@/lib/secrets";
import { ago } from "@/lib/time";
import { small } from "./problems";
import { showRow } from "./invite-link";
import { useLinkedPlace } from "./linked-place";

import {T, useI18n} from "@/i18n";

// The app's small text field (index.css, `.dc-field`): 32px, 40px on a touch screen.
const field = "dc-field is-sm";

/** The Secrets row's id: the add-editor dialog's "Secrets" link scrolls to it. */
export const SECRETS_ROW_ID = "secrets";

/**
 * Its secrets (Settings → Secrets; src/app/bot-secrets.ts): API keys and tokens for the services its code calls, which
 * it reads as ctx.secrets.NAME. Names show here; a value goes in once and never comes back. `asked`: a name from the
 * address (`?secret=NAME`, request_bot_secret's card), its form open and the value field focused. Its hosts and body
 * setting are suggested only by camel-builder's request waiting on it (the server's record), never by the address.
 */
export function SecretsRow({ bot, asked }: { bot: Bot; asked?: string | undefined }) {
  const { t: translateMessage } = useMessageTranslation();
  // The owner's whole list (never one kept from when they were an editor).
  const { read, data } = useBotSecretsAs(bot);
  const secrets = { ...read, data };
  const name = secretName(asked ?? "");
  const ask = useQuery({ queryKey: keys.secretAsk(bot.id, name), queryFn: () => api.botSecretAsk(bot.id, name), enabled: !!asked, staleTime: 0 });
  const [editing, setEditing] = useState<{ name: string; fixed: boolean; requested?: boolean } | null>(asked ? { name, fixed: true, requested: true } : null);
  useLinkedPlace(SECRETS_ROW_ID, { ready: !!secrets.data?.available, open: () => {
    // A link asking for a named secret already scrolls here and focuses its value field.
    if (!asked) showRow(SECRETS_ROW_ID);
  } });
  const row = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (asked) row.current?.scrollIntoView({ block: "center" });
  }, [asked]);
  if (secrets.data && !secrets.data.available) return null;
  const list = secrets.data?.secrets ?? [];
  const saved = list.find(secret => secret.name === editing?.name);
  const suggestion = editing?.requested && ask.isSuccess && ask.data.asked ? ask.data : undefined;
  const full = !!secrets.data && list.length >= secrets.data.max;
  return (
    <div ref={row} id={SECRETS_ROW_ID} className="flex scroll-mt-20 flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <div className="grid gap-0.5 text-sm">
        <b data-row-title tabIndex={-1} className="font-semibold text-dc-strong outline-none"><T source={"Secrets"} /></b>
        <span className="text-[13px] text-muted-foreground">
           <T source={"API keys and tokens for services"} /> {bot.name}  <T source={"calls. Its code reads each as"} /> <code className="font-mono text-foreground">ctx.secrets.NAME</code>  <T source={"and can only send it to those services."} /></span>
      </div>
      {secrets.isError ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {errorText(secrets.error)}
        </p>
      ) : null}
      <UnboundSecretsWarning name={bot.name} secrets={list} />
      {list.length ? (
        <ul className="grid gap-1.5">
          {list.map((secret) => (
            <SecretItem key={secret.name} bot={bot} name={secret.name} hosts={secret.hosts} updatedAt={secret.updatedAt} onReplace={() => setEditing({ name: secret.name, fixed: true })} />
          ))}
        </ul>
      ) : null}
      {editing ? (
        secrets.data && (!editing.requested || ask.isFetchedAfterMount) ? (
          <SecretForm key={editing.name} bot={bot} name={editing.name} fixed={editing.fixed}
            preserveUnboundHosts={saved?.hosts === null && suggestion?.hosts === undefined}
            initialHosts={(suggestion?.hosts ?? saved?.hosts)?.join(", ") ?? ""}
            initialInBody={suggestion?.inBody ?? saved?.inBody ?? false}
            replacing={!!saved} requestedFor={suggestion && saved ? saved : null} onDone={() => setEditing(null)} />
        ) : null
      ) : (
        <div>
          <Tip text={full ? translateMessage("{value1} has {value2} secrets, the most a bot can have", { value1: bot.name, value2: secrets.data?.max ?? 0 }) : null}>
            <Button variant="grey" className={small} disabled={!secrets.data || full} onClick={() => setEditing({ name: "", fixed: false })}>
              <Plus aria-hidden />
               <T source={"Add a secret"} /></Button>
          </Tip>
        </div>
      )}
      <p className="flex items-start gap-1.5 text-xs leading-4 text-muted-foreground">
        <Lock aria-hidden className="mt-0.5 size-3 shrink-0" />
        <span>
           <T source={"Kept encrypted. Nobody sees a value again: not you, not"} /> <span className="whitespace-nowrap"><T source={"camel-builder"} /></span><T source={", not its code."} /></span>
      </p>
    </div>
  );
}

/**
 * For an editor: the secrets they set themselves (after a transfer, the old owner's keys), which they can remove while
 * they can open the bot (src/app/bot-secrets.ts). Never a value, never anyone else's (the server sends only theirs).
 * Shown only when there are some.
 */
export function YourSecretsRow({ bot }: { bot: Bot }) {
  const { t } = useI18n();
  // Their own list (`mine`): never the owner-wide one kept from when they owned it.
  const { data } = useBotSecretsAs(bot);
  const list = data?.available ? data.secrets : [];
  if (!list.length) return null;
  return (
    <div id="your-secrets" className="flex flex-col gap-3 border-t px-4 py-3.5 first:border-t-0">
      <div className="grid gap-0.5 text-sm">
        <b data-row-title tabIndex={-1} className="font-semibold text-dc-strong outline-none">{t("Secrets you added")}</b>
        <span className="text-[13px] text-pretty text-muted-foreground">{t("{name} keeps using these keys until you or its owner remove them. Nobody can see their values.", { name: bot.name })}</span>
      </div>
      <ul className="grid gap-1.5">
        {list.map((secret) => <SecretItem key={secret.name} bot={bot} name={secret.name} hosts={secret.hosts} updatedAt={secret.updatedAt} />)}
      </ul>
    </div>
  );
}

function SecretItem({ bot, name, hosts, updatedAt, onReplace }: { bot: Bot; name: string; hosts: string[] | null; updatedAt: string; onReplace?: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { locale } = useI18n();
  const client = useQueryClient();
  const remove = useMutation({
    mutationFn: () => api.removeBotSecret(bot.id, name),
    onSuccess: () => {
      client.setQueryData<BotSecrets>(keys.secrets(bot.id), (old) => (old ? { ...old, secrets: old.secrets.filter((secret) => secret.name !== name) } : old));
      toast.success(translateText("{value1} is removed", { value1: String(name) }));
    },
    onError: (error) => toast.error(errorText(error)),
  });
  return (
    // Its words on the left (wrapping among themselves on a phone), Edit and remove always on the right.
    <li className="flex items-center gap-2 rounded-md bg-dc-field py-2 pr-1 pl-3">
      <KeyRound aria-hidden className="size-4 flex-none text-muted-foreground" />
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
        <code className="font-mono text-[13px] wrap-anywhere text-dc-strong">{name}</code>
        <span className="text-xs text-muted-foreground"><T source={"Set"} /> {ago(Date.parse(updatedAt), Date.now(), locale)}</span>
        <span className="min-w-0 text-xs wrap-anywhere text-muted-foreground">{hosts?.length ? hosts.join(", ") : hosts === null ? <T source={"Add the hosts this secret is for"} /> : <T source={"HMAC or platform use only"} />}</span>
      </div>
      <div className="flex flex-none items-center">
        {onReplace ? (
          <Button variant="ghost" className={small} onClick={onReplace}>
             <T source={"Edit"} /><span className="sr-only"> {name}</span>
          </Button>
        ) : null}
        <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={translateMessage("Remove {value1}", { value1: name })} disabled={remove.isPending} onClick={() => remove.mutate()}>
          <Trash2 />
        </Button>
      </div>
    </li>
  );
}

/**
 * `requestedFor`: the saved secret, when camel-builder's request opened its form. A request that would send it somewhere
 * new (a site not in its saved list, or in request bodies) needs its value pasted again, so no request (whatever words
 * led to it, a link's in the chat box included) moves a live key with one Save.
 */
function SecretForm({ bot, name: given, fixed, initialHosts, initialInBody, preserveUnboundHosts, replacing, requestedFor, onDone }: { bot: Bot; name: string; initialHosts: string; initialInBody: boolean; preserveUnboundHosts: boolean; fixed: boolean; replacing: boolean; requestedFor?: { hosts: string[] | null; inBody: boolean } | null; onDone: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const client = useQueryClient();
  const nameId = useId();
  const valueId = useId();
  const [name, setName] = useState(given);
  const [value, setValue] = useState("");
  const [hostText, setHostText] = useState(initialHosts);
  const hostsId = useId();
  const [inBody, setInBody] = useState(initialInBody);
  // "Allow in request body" shows only where ctx.fetch can send it: with hosts, or an older secret's (none set, which go
  // anywhere). Hidden, it isn't sent ticked.
  const bodyShown = !!hostText.trim() || preserveUnboundHosts;
  let hosts: string[] = [];
  let hostError = "";
  try { hosts = normalizeSecretHosts(hostText.trim() ? hostText.split(",") : []); } catch { hostError = t("Use a public hostname like api.stripe.com or *.example.com, not a public suffix or private address"); }
  // As the form opened: the request can be gone a moment later (answered elsewhere, expired, read again) while its
  // hosts stay in the field. Every host not in its saved list counts, for an older secret with none too, since on a
  // shared bot that one goes nowhere until it has hosts.
  const [opened] = useState(requestedFor);
  const widens = !!opened && (hosts.some(host => !(opened.hosts ?? []).includes(host)) || (inBody && bodyShown && !opened.inBody));
  // A blank value keeps the saved one.
  const keeps = replacing && !widens;
  const valueRef = useRef<HTMLInputElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  useEffect(() => (fixed ? valueRef.current : nameRef.current)?.focus(), [fixed]);
  const save = useMutation({
    mutationFn: () => api.setBotSecret(bot.id, name, value || undefined, preserveUnboundHosts && !hostText.trim() ? undefined : hosts, inBody && bodyShown),
    onSuccess: (saved) => {
      void client.invalidateQueries({ queryKey: keys.secrets(bot.id) });
      setValue("");
      toast.success(translateText("{value1} is saved for {value2}", { value1: String(saved.name), value2: String(bot.name) }));
      onDone();
    },
  });
  return (
    <form
      className="grid gap-2 rounded-md border px-3 py-3"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (name && (value.trim() || keeps) && !hostError) save.mutate();
      }}
    >
      <div className="grid gap-2">
        <label htmlFor={nameId} className={fieldLabel}>
           <T source={"Name"} /></label>
        <input
          ref={nameRef}
          id={nameId}
          className={`${field} font-mono`}
          value={name}
          readOnly={fixed}
          maxLength={40}
          placeholder={t("STRIPE_KEY")}
          spellCheck={false}
          onChange={(event) => setName(secretName(event.target.value))}
        />
      </div>
      <div className="grid gap-2">
        <label htmlFor={valueId} className={fieldLabel}>
          {keeps ? translateMessage("New value") : translateMessage("Value")}
        </label>
        <input
          ref={valueRef}
          id={valueId}
          type="password"
          className={`${field} font-mono`}
          value={value}
          maxLength={2000}
          autoComplete="new-password"
          spellCheck={false}
          placeholder={t("Paste the key or token")}
          aria-describedby={replacing ? `${valueId}-keep` : undefined}
          onChange={(event) => setValue(event.target.value)}
        />
        {replacing ? <p id={`${valueId}-keep`} className="text-xs text-muted-foreground">{keeps ? <T source={"Leave the value blank to keep it"} /> : <T source={"To let it go somewhere new, paste its value again."} />}</p> : null}
      </div>
      <div className="grid gap-2">
        <label htmlFor={hostsId} className={fieldLabel}><T source={"Hosts (comma-separated)"} /></label>
        <input id={hostsId} className={field} value={hostText} onChange={event => setHostText(event.target.value)} placeholder="api.stripe.com, *.example.com" aria-invalid={!!hostError} aria-describedby={`${hostsId}-help`} />
        <p id={`${hostsId}-help`} className="text-xs text-muted-foreground">{t("The sites this key may be sent to. Leave empty for a key only used for signing.")}</p>
        {hostError ? <p role="alert" className="text-xs text-dc-red-text">{hostError}</p> : null}
        {bodyShown ? <Checkbox className="mt-1 text-sm" label={<T source={"Allow in request body"} />} checked={inBody} onCheckedChange={setInBody} /> : null}
      </div>
      {save.isError ? (
        <p role="alert" className="text-[13px] text-dc-red-text">
          {errorText(save.error)}
        </p>
      ) : null}
      <div className="flex items-center gap-2">
        <Button type="submit" variant="blurple" className={small} disabled={!name || (!value.trim() && !keeps) || !!hostError || save.isPending}>
           <T source={"Save"} /></Button>
        <Button type="button" variant="grey" className={small} onClick={onDone}>
           <T source={"Cancel"} /></Button>
      </div>
    </form>
  );
}

/** Secrets with no hosts, which stop working once the bot has editors (Add an editor says it too). */
export function UnboundSecretsWarning({ name, secrets }: { name: string; secrets: BotSecret[] }) {
  const { t } = useI18n();
  const names = secrets.filter(unboundSecret).map(secret => secret.name);
  // As the add-editor dialog's callout, which links here.
  return names.length ? (
    <div role="alert" className="flex gap-2.5 rounded-[8px] border border-warning bg-warning/10 px-3 py-2.5 text-sm text-dc-text">
      <TriangleAlert aria-hidden className="mt-px size-[18px] flex-none text-warning" />
      <p>{t("These secrets have no hosts yet and won't work while {name} has editors: {secrets}", { name, secrets: names.join(", ") })}</p>
    </div>
  ) : null;
}
