import { translate as translateText } from "@/i18n";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ChevronRight } from "lucide-react";
import { useId, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText } from "@/api/queries";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { small } from "./problems";

import { T } from "@/i18n";

/**
 * Settings → Webhooks: the bot's inbound webhook URLs (src/app/webhooks.ts), only when it has some. Each is a secret, for
 * its owner alone: copy it into the service, rotate it (asks first: the old URL stops at once), or fire a test POST into
 * the test channel, where the saved code runs it on test data.
 */
export function WebhooksRow({ bot }: { bot: Bot }) {
  const hooks = useQuery({ queryKey: ["webhooks", bot.id], queryFn: () => api.webhooks(bot.id) });
  const [body, setBody] = useState('{"test":true}');
  const [rotating, setRotating] = useState<string | null>(null);
  const bodyId = useId();
  const rotate = useMutation({
    mutationFn: (name: string) => api.rotateWebhook(bot.id, name),
    onSuccess: async () => {
      await hooks.refetch();
      setRotating(null);
      toast.success(translateText("URL rotated. Give your service the new one."), { id: `webhooks-${bot.id}` });
    },
    onError: (error) => toast.error(errorText(error), { id: `webhooks-${bot.id}` }),
  });
  const test = useMutation({
    mutationFn: async (name: string) => {
      const result = await api.preview(bot.id, { kind: "webhook", webhook: name, content: body });
      if (!result.outcome?.ok) throw new Error(result.outcome?.error ?? "The test webhook failed: see the test channel.");
    },
    onSuccess: () => toast.success(translateText("Test webhook ran: see the test channel."), { id: `webhooks-${bot.id}` }),
    onError: (error) => toast.error(errorText(error), { id: `webhooks-${bot.id}` }),
  });
  if (!hooks.data?.length) return null;
  return (
    <div className="border-t px-4 py-2">
      <Collapsible>
        <CollapsibleTrigger className="group inline-flex min-h-8 items-center gap-1 rounded-sm py-1 text-sm text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-ring">
           <T source={"Webhooks"} /> <ChevronRight aria-hidden className="size-3.5 transition-transform group-data-[state=open]:rotate-90" />
        </CollapsibleTrigger>
        <CollapsibleContent className="grid gap-3 py-2">
          <p className="text-[13px] text-muted-foreground">
             <T source={"Paste a URL into the service's webhook settings. Keep them private: anyone with one can send"} /> {bot.name}  <T source={"events."} /> </p>
          {hooks.data.map((hook) => (
            <div key={hook.name} className="grid min-w-0 gap-1.5">
              <label htmlFor={`webhook-${bot.id}-${hook.name}`} className="text-sm font-semibold text-dc-strong">
                {hook.name}
              </label>
              <Input id={`webhook-${bot.id}-${hook.name}`} readOnly value={hook.url} className="font-mono text-xs" onFocus={(event) => event.target.select()} />
              <div className="flex flex-wrap gap-2">
                <Button variant="grey" className={small} onClick={() => void navigator.clipboard.writeText(hook.url).then(() => toast.success(translateText("URL copied")), () => toast.error(translateText("Couldn't copy: select the URL and copy it.")))}>
                   <T source={"Copy"} /> </Button>
                <Button variant="grey" className={small} disabled={test.isPending} onClick={() => test.mutate(hook.name)}>
                   <T source={"Send test"} /> </Button>
                <Button variant="text-link" className={small} disabled={rotate.isPending} onClick={() => setRotating(hook.name)}>
                   <T source={"Rotate…"} /> </Button>
              </div>
            </div>
          ))}
          <div className="grid gap-1.5">
            <label htmlFor={bodyId} className="text-sm text-dc-strong">
               <T source={"Test body"} /> </label>
            <Textarea id={bodyId} className="font-mono text-xs" value={body} maxLength={4000} onChange={(event) => setBody(event.target.value)} />
            <span className="text-[13px] text-muted-foreground"><T source={"A test has no signature header: code that checks signatures should refuse it."} /></span>
          </div>
        </CollapsibleContent>
      </Collapsible>
      <AlertDialog open={rotating !== null} onOpenChange={(open) => !open && setRotating(null)}>
        <AlertDialogContent className="border-input bg-popover">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-dc-strong"><T source={"Rotate the"} /> {rotating}  <T source={"URL?"} /></AlertDialogTitle>
            <AlertDialogDescription><T source={"The old URL stops working at once: events the service sends there are refused until you give it the new one."} /></AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel asChild>
              <Button variant="text-link"><T source={"Cancel"} /></Button>
            </AlertDialogCancel>
            <Button variant="danger" disabled={rotate.isPending} onClick={() => rotating && rotate.mutate(rotating)}>
               <T source={"Rotate URL"} /> </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
