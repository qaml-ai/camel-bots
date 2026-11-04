import { Check, ChevronRight, X } from "lucide-react";
import { Switch as SwitchPrimitive } from "radix-ui";
import { lazy, Suspense, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { toast } from "sonner";
import type { Me } from "@/api";
import { useReferrals, useUpdateMe } from "@/api/queries";
import { DiscordIcon } from "@/components/discord-icon";
import { Button } from "@/components/ui/button";
import { UserAvatar } from "@/components/user-menu";
import { localeNames, locales, translate, useI18n, type Locale } from "@/i18n";
import { cn } from "@/lib/utils";
import { REFERRAL_COPY as referralCopy } from "@shared/referral-copy";

// "Your email": its code loads when it first opens.
const EmailDialog = lazy(() => import("@/components/discord/email-dialog").then((module) => ({ default: module.EmailDialog })));

/** A section's small heading, Discord's: bold capitals in the muted grey. */
export function Label({ children, id, className }: { children: ReactNode; id?: string; className?: string }) {
  return (
    <h2 id={id} className={cn("text-xs font-bold tracking-[0.02em] text-muted-foreground uppercase", className)}>
      {children}
    </h2>
  );
}

/**
 * The main colour of a picture, as Discord gives someone without a banner one in their picture's colour: the most
 * common of its colours, on a small copy. null until it's read, and when it can't be (no picture, or one served
 * without CORS headers, which taints the canvas).
 */
function usePictureColor(url: string | null | undefined) {
  const [color, setColor] = useState<string | null>(null);
  useEffect(() => {
    setColor(null);
    if (!url) return;
    let live = true;
    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      try {
        const size = 24;
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = size;
        const context = canvas.getContext("2d", { willReadFrequently: true });
        if (!context) return;
        context.drawImage(image, 0, 0, size, size);
        const { data } = context.getImageData(0, 0, size, size);
        const buckets = new Map<number, { count: number; r: number; g: number; b: number }>();
        for (let i = 0; i < data.length; i += 4) {
          if (data[i + 3]! < 128) continue;
          const [r, g, b] = [data[i]!, data[i + 1]!, data[i + 2]!];
          const key = ((r >> 5) << 6) | ((g >> 5) << 3) | (b >> 5);
          const bucket = buckets.get(key) ?? { count: 0, r: 0, g: 0, b: 0 };
          bucket.count++;
          bucket.r += r;
          bucket.g += g;
          bucket.b += b;
          buckets.set(key, bucket);
        }
        let best: { count: number; r: number; g: number; b: number } | undefined;
        for (const bucket of buckets.values()) if (!best || bucket.count > best.count) best = bucket;
        if (live && best) setColor(`rgb(${Math.round(best.r / best.count)} ${Math.round(best.g / best.count)} ${Math.round(best.b / best.count)})`);
      } catch {
        // Unreadable: the banner stays blurple.
      }
    };
    image.src = url;
    return () => {
      live = false;
    };
  }, [url]);
  return color;
}

/**
 * My account: who they're signed in as (their Discord name and picture, on a card like Discord's own; neither changes
 * here) and their email, with Change or Add (the "Your email" dialog: help replies and bot alerts go there). On a phone
 * the email is a row of its own under the card, as Discord mobile's account screen has.
 */
export function AccountSection({ me }: { me: Me }) {
  const { t } = useI18n();
  const [email, setEmail] = useState<boolean | null>(null);
  // The button that opened "Your email" (the card's on a wide screen, the row on a phone), for the focus after.
  const opener = useRef<HTMLButtonElement | null>(null);
  const banner = usePictureColor(me.avatarUrl);
  const open = (button: HTMLButtonElement) => {
    opener.current = button;
    setEmail(true);
  };
  const hint = me.email
    ? t("We send help replies and bot alerts here. Changing it here doesn't change your Discord account.")
    : t("Add one to get help replies and bot alerts by email.");
  return (
    <>
      <section aria-label={t("Your Discord account")} className="overflow-hidden rounded-lg border border-input bg-card">
        <div className="relative">
          <div aria-hidden className="h-[100px] bg-brand transition-colors duration-300 max-md:h-16" style={banner ? { backgroundColor: banner } : undefined} />
          <UserAvatar
            me={me}
            className="absolute top-[72px] left-4 size-[94px] border-[7px] border-card text-[80px] max-md:top-10 max-md:size-[82px] max-md:border-[5px] max-md:text-[72px]"
            initialClassName="text-[0.42em] font-bold text-white"
          />
          <div className="flex min-h-[72px] items-start py-3 pr-4 pl-[124px] max-md:min-h-[66px] max-md:pl-[110px]">
            <div className="grid min-w-0 gap-1">
              <span className="truncate text-xl leading-6 font-semibold text-dc-strong max-md:text-lg">{me.name}</span>
              <span className="flex items-start gap-1.5 text-sm leading-5 text-muted-foreground">
                <DiscordIcon className="mt-0.5 size-4 flex-none" />
                {t("Your name and picture come from Discord.")}
              </span>
            </div>
          </div>
        </div>
        <div className="m-4 mt-2 rounded-lg bg-dc-window p-4 max-md:hidden">
          <div className="flex items-center gap-4">
            <div className="grid min-w-0 flex-1 gap-1">
              <Label>{t("Email")}</Label>
              <span className="text-base wrap-anywhere text-dc-strong">{me.email ? me.email.address : t("No email yet")}</span>
              <span className="text-sm text-muted-foreground">{hint}</span>
            </div>
            <Button variant="grey" size="sm" className="flex-none" onClick={(event) => open(event.currentTarget)}>
              {me.email ? t("Change") : t("Add email")}
            </Button>
          </div>
        </div>
      </section>
      <section aria-label={t("Account information")} className="mt-6 grid gap-2 md:hidden">
        <Label className="px-1">{t("Account information")}</Label>
        <button
          type="button"
          onClick={(event) => open(event.currentTarget)}
          className="flex min-h-[52px] items-center gap-3 rounded-lg border border-input bg-card px-4 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-accent"
        >
          <span className="font-medium text-dc-strong">{t("Email")}</span>
          <span className="min-w-0 flex-1 truncate text-right text-muted-foreground">{me.email ? me.email.address : t("Add email")}</span>
          <ChevronRight aria-hidden className="size-4 flex-none text-muted-foreground" />
        </button>
        <p className="px-1 text-[13px] text-muted-foreground">{hint}</p>
      </section>
      {email === null ? null : (
        <Suspense fallback={null}>
          <EmailDialog open={email} onOpenChange={setEmail} returnFocus={opener} />
        </Suspense>
      )}
    </>
  );
}

/** One setting with Discord's switch on its right: its name, and under it what it does. */
export function SwitchRow({ title, hint, checked, disabled, onChange, className }: { title: string; hint: string; checked: boolean; disabled: boolean; onChange: (checked: boolean) => void; className?: string }) {
  const id = useId();
  const hintId = useId();
  return (
    <div className={cn("flex items-start gap-4 border-b border-input py-5 last:border-b-0 max-md:py-3.5", className)}>
      <div className="grid min-w-0 flex-1 gap-2 max-md:gap-1">
        <label htmlFor={id} className="text-base leading-5 font-medium text-dc-strong">
          {title}
        </label>
        <p id={hintId} className="text-sm text-muted-foreground">
          {hint}
        </p>
      </div>
      <SwitchPrimitive.Root
        id={id}
        checked={checked}
        disabled={disabled}
        aria-describedby={hintId}
        onCheckedChange={onChange}
        className="group/switch relative inline-flex h-6 w-10 flex-none items-center rounded-full bg-[#80848e] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60 data-[state=checked]:bg-brand"
      >
        <SwitchPrimitive.Thumb className="grid size-[18px] translate-x-[3px] place-items-center rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/0.3)] transition-transform duration-150 data-[state=checked]:translate-x-[19px] motion-reduce:transition-none">
          <Check aria-hidden strokeWidth={4} className="hidden size-2.5 text-brand group-data-[state=checked]/switch:block" />
          <X aria-hidden strokeWidth={4} className="size-2.5 text-[#80848e] group-data-[state=checked]/switch:hidden" />
        </SwitchPrimitive.Thumb>
      </SwitchPrimitive.Root>
    </div>
  );
}

/** What we message them about (PATCH /api/me): a bot's problems, tips for getting bots used, free credit updates, and credits running low. */
export function NotificationsSection({ me }: { me: Me }) {
  const { t } = useI18n();
  const update = useUpdateMe();
  const referrals = useReferrals(me.referrals === true).data;
  const save = (patch: { notifyOffline?: boolean; notifyTips?: boolean; notifyReferrals?: boolean; notifyCreditsLow?: boolean }) =>
    update.mutate(patch, { onError: () => toast.error(translate("Couldn't change that. Try again.")) });
  return (
    <section aria-label={t("Messages we send you")}>
      <Label className="max-md:mb-2 max-md:px-1">{t("Messages we send you")}</Label>
      {/* Bare rows on a wide screen, as Discord's; on a phone one card, as Discord mobile's. */}
      <div className="max-md:rounded-lg max-md:border max-md:border-input max-md:bg-card max-md:px-4">
      <SwitchRow
        title={t("Tell me when a bot has a problem")}
        hint={me.email ? t("A DM from camelBot, and an email to {value1}.", { value1: me.email.address }) : t("A DM from camelBot.")}
        checked={me.notifyOffline ?? true}
        disabled={update.isPending}
        onChange={(checked) => save({ notifyOffline: checked })}
      />
      <SwitchRow
        title={t("Tips for getting my bots used")}
        hint={t("A DM from camelBot when a bot gets its first user, or if nobody has tried it yet.")}
        checked={me.notifyTips ?? true}
        disabled={update.isPending}
        onChange={(checked) => save({ notifyTips: checked })}
      />
      {referrals?.enabled ? (
        <SwitchRow
          title={referralCopy.updates}
          hint={referralCopy.updatesHelp}
          checked={me.notifyReferrals ?? true}
          disabled={update.isPending}
          onChange={(checked) => save({ notifyReferrals: checked })}
        />
      ) : null}
      {/* Only while paid credits are on: off until they turn it on (it's also under Settings' Credits and usage). */}
      {me.credits ? (
        <SwitchRow
          title={t("Credits running low")}
          hint={t("A DM from camelBot when your credits won't last until free AI resets.")}
          checked={me.notifyCreditsLow ?? false}
          disabled={update.isPending}
          onChange={(checked) => save({ notifyCreditsLow: checked })}
        />
      ) : null}
      </div>
    </section>
  );
}

/**
 * The app's language, as Discord's Language page lists them: each in its own words, and in the current language beside
 * it. Saved to the account, it's camel-builder's language too (the server's src/api/builder.ts).
 */
export function LanguageSection() {
  const { t, locale, setLocale } = useI18n();
  const labelId = useId();
  let names: Intl.DisplayNames | null = null;
  try {
    names = new Intl.DisplayNames([locale], { type: "language" });
  } catch {
    // An old browser: each language in its own words only.
  }
  return (
    <div className="grid gap-2">
      <Label id={labelId}>{t("Select a language")}</Label>
      <p className="pb-2 text-sm text-muted-foreground">{t("The app and camel-builder use the language you pick.")}</p>
      <div role="radiogroup" aria-labelledby={labelId} className="grid gap-2">
        {locales.map((code: Locale) => {
          const selected = code === locale;
          const here = names?.of(code);
          return (
            <label
              key={code}
              className={cn(
                "flex min-h-11 cursor-pointer items-center gap-3 rounded-lg px-3 py-2.5 transition-colors has-focus-visible:outline-2 has-focus-visible:outline-offset-2 has-focus-visible:outline-ring",
                selected ? "bg-accent text-dc-strong" : "bg-card text-dc-text hover:bg-white/5",
              )}
            >
              <input type="radio" name="language" value={code} checked={selected} onChange={() => setLocale(code)} className="sr-only" />
              <span aria-hidden className={cn("grid size-5 flex-none place-items-center rounded-full border-2", selected ? "border-brand bg-brand" : "border-muted-foreground")}>
                {selected ? <span className="size-2 rounded-full bg-white" /> : null}
              </span>
              <span lang={code} className="flex-1 font-medium">
                {localeNames[code]}
              </span>
              {here && here !== localeNames[code] ? <span className="text-sm text-muted-foreground">{here}</span> : null}
            </label>
          );
        })}
      </div>
    </div>
  );
}
