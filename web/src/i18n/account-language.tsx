import { useEffect, useRef, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { api } from "@/api";
import { keys, useMe } from "@/api/queries";
import { errorText } from "@/lib/errors";
import { useI18n, validLocale, type Locale } from "@/i18n";

/** A link or picker choice wins for this visit; otherwise use the account's saved language. */
export function AccountLanguage({ children }: { children: ReactNode }) {
  const { data: me, isPending } = useMe();
  const { locale, requestedLocale, preferenceRevision, accountLocale } = useI18n();
  const client = useQueryClient();
  const attempted = useRef("");
  const save = useMutation({
    // Preserve the order of quick changes even when an earlier request is slow.
    scope: { id: "account-language" },
    mutationFn: (preferredLocale: Locale) => api.updateMe({ preferredLocale }),
    onSuccess: result => { client.setQueryData(keys.me, result); },
    onError: error => { toast.error(errorText(error)); },
  });
  useEffect(() => {
    if (!me) return;
    if (requestedLocale) {
      const key = `${me.id}:${requestedLocale}:${preferenceRevision}`;
      if (attempted.current === key) return;
      attempted.current = key;
      if (me.preferredLocale !== requestedLocale || save.isPending) save.mutate(requestedLocale);
    } else {
      const preferred = validLocale(me.preferredLocale);
      if (preferred && preferred !== locale) accountLocale(preferred);
    }
  }, [me?.id, me?.preferredLocale, requestedLocale, preferenceRevision, locale, accountLocale, save.mutate, save.isPending]);
  // Mount draft forms after the saved language is loaded, so their initial text uses it too.
  if (isPending || (!requestedLocale && me && validLocale(me.preferredLocale) && validLocale(me.preferredLocale) !== locale)) {
    return <div className="min-h-dvh" aria-busy="true" />;
  }
  return <>{children}</>;
}
