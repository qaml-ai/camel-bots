import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Download, Trash2 } from "lucide-react";
import { useEffect, useId, useState } from "react";
import { toast } from "sonner";
import { api, type Bot } from "@/api";
import { errorText, keys, useAppsAvailable, useUpdateBot } from "@/api/queries";
import { AlertDialog, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Switch } from "@/components/ui/switch";
import { EMOJI_CHOICES, slugName } from "@/lib/naming";
import { IdentityDialog } from "./identity/identity-dialog";

function Row({ title, hint, children, htmlFor }: { title: string; hint?: string; children: React.ReactNode; htmlFor?: string }) {
  return (
    <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center">
      <div className="min-w-0 flex-1">
        <Label htmlFor={htmlFor} className="text-sm font-medium">{title}</Label>
        {hint ? <p className="mt-0.5 text-sm text-muted-foreground">{hint}</p> : null}
      </div>
      {children}
    </div>
  );
}

/** Rename, emoji, pause, export, delete. */
export function SettingsPanel({ bot, onDeleted }: { bot: Bot; onDeleted?: () => void }) {
  const update = useUpdateBot(bot.id);
  const [name, setName] = useState(bot.name);
  useEffect(() => setName(bot.name), [bot.name]);
  const nameId = useId();
  const pauseId = useId();
  const [identity, setIdentity] = useState(false);
  const ownApps = useAppsAvailable() || !!bot.app;
  const inDiscord = bot.releasedVersion !== null && bot.bindings.length > 0;
  const rename = () => {
    const next = name.trim();
    if (next && next !== bot.name) update.mutate({ name: next }, { onSuccess: () => toast.success(`Renamed to ${next}`) });
    else setName(bot.name);
  };

  return (
    <div className="divide-y">
      {ownApps ? <Row title="Discord app" hint={bot.app ? `Runs as ${bot.app.name}, its own Discord app${bot.app.status !== "ready" ? " (needs a new token)" : ""}.` : "Runs as camel bots. Give it its own name, avatar and commands."}>
        <Button variant="outline" className="gap-2" onClick={() => setIdentity(true)}>
          {bot.app?.avatarUrl ? <img src={bot.app.avatarUrl} alt="" className="size-5 rounded-full" /> : null}
          {bot.app ? "Manage" : "Use your own app"}
        </Button>
        <IdentityDialog bot={bot} open={identity} onOpenChange={setIdentity} />
      </Row> : null}
      <Row title="Name" hint={bot.app ? "It follows its Discord app's name. To change it, rename the app under Discord app." : `Its command in Discord will be /${slugName(name) || bot.name}`} htmlFor={nameId}>
        <Input id={nameId} value={name} maxLength={32} readOnly={!!bot.app} onChange={(event) => setName(event.target.value)} onBlur={rename} onKeyDown={(event) => event.key === "Enter" && rename()} className="sm:w-56" />
      </Row>
      <Row title="Emoji" hint="Its face, wherever it shows.">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" className="size-11 p-0 text-2xl" aria-label={`Emoji: ${bot.avatarEmoji}. Change`}>{bot.avatarEmoji}</Button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-64">
            <div role="group" aria-label="Pick an emoji" className="grid grid-cols-6 gap-1">
              {EMOJI_CHOICES.map((emoji) => (
                <button key={emoji} type="button" aria-label={emoji} aria-pressed={emoji === bot.avatarEmoji} onClick={() => update.mutate({ avatarEmoji: emoji })} className="grid size-9 place-items-center rounded-md text-xl hover:bg-accent aria-pressed:bg-brand-soft">
                  {emoji}
                </button>
              ))}
            </div>
          </PopoverContent>
        </Popover>
      </Row>
      {inDiscord || bot.status === "paused" ? (
        <Row title="Pause" hint={bot.status === "paused" ? `${bot.name} is paused: it ignores messages and commands.` : "Stop answering in Discord for now. Nothing is lost."} htmlFor={pauseId}>
          <Switch id={pauseId} checked={bot.status === "paused"} onCheckedChange={(paused) => update.mutate({ paused }, { onSuccess: (next) => toast(paused ? `${next.name} is paused` : `${next.name} is back`) })} />
        </Row>
      ) : null}
      <Row title="Export data" hint="Download everything your bot has saved.">
        <Button asChild variant="outline" className="gap-2">
          <a href={api.exportUrl(bot.id)} download={`${bot.name}.sqlite`}>
            <Download />
            Export
          </a>
        </Button>
      </Row>
      <Row title="Delete bot" hint="Removes it from Discord and deletes its versions and data.">
        <DeleteBot bot={bot} onDeleted={onDeleted} />
      </Row>
    </div>
  );
}

function DeleteBot({ bot, onDeleted }: { bot: Bot; onDeleted?: () => void }) {
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState("");
  const client = useQueryClient();
  const navigate = useNavigate();
  const inputId = useId();
  const remove = useMutation({
    mutationFn: () => api.deleteBot(bot.id),
    onSuccess: () => {
      client.setQueryData<Bot[]>(keys.bots, (bots) => bots?.filter((candidate) => candidate.id !== bot.id));
      client.removeQueries({ queryKey: keys.bot(bot.id) });
      toast(`${bot.name} is deleted`);
      onDeleted?.();
      void navigate({ to: "/" });
    },
    onError: (error) => toast.error(errorText(error)),
  });
  return (
    <AlertDialog open={open} onOpenChange={(next) => { setOpen(next); setTyped(""); }}>
      <Button variant="outline" className="gap-2 text-destructive hover:text-destructive" onClick={() => setOpen(true)}>
        <Trash2 />
        Delete
      </Button>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Delete {bot.name}?</AlertDialogTitle>
          <AlertDialogDescription>It leaves every server it's in, and its versions and data are gone for good.</AlertDialogDescription>
        </AlertDialogHeader>
        <form
          id="delete-bot"
          onSubmit={(event) => {
            event.preventDefault();
            if (typed === bot.name) remove.mutate();
          }}
          className="space-y-1.5"
        >
          <Label htmlFor={inputId} className="font-normal">Type <strong>{bot.name}</strong> to confirm</Label>
          <Input id={inputId} autoComplete="off" value={typed} onChange={(event) => setTyped(event.target.value)} />
        </form>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <Button type="submit" form="delete-bot" variant="destructive" disabled={typed !== bot.name || remove.isPending}>Delete {bot.name}</Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
