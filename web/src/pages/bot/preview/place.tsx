import { Hash, X } from "lucide-react";
import { useState } from "react";
import type { CommandModal, PreviewPlace } from "@/api";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuSeparator, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";

/**
 * Who you talk to the bot as in its test channel (you, or someone else in the server), and where (its own channel or
 * #general): what a bot does with several people and channels can be tried.
 */
const PEOPLE = { alex: "Alex", sam: "Sam" } as const;

export function PlacePicker({ place, me, channel, onChange }: { place: PreviewPlace; me: string; channel: string; onChange: (place: PreviewPlace) => void }) {
  const who = place.as ? PEOPLE[place.as] : me;
  const where = place.channel === "general" ? "general" : channel;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        aria-label={`Talking as ${who} in #${where}. Change who or where`}
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full text-[11px] font-semibold text-white outline-none focus-visible:outline-2 focus-visible:outline-ring",
          place.as ? "bg-[#3ba55c]" : "bg-[#5865f2]",
        )}
      >
        {who.slice(0, 1).toUpperCase()}
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-[220px]">
        <DropdownMenuLabel className="text-xs text-muted-foreground">Talk as</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={place.as ?? "me"} onValueChange={(value) => onChange({ ...place, as: value === "me" ? undefined : (value as "alex" | "sam") })}>
          <DropdownMenuRadioItem value="me">{me} (you)</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="alex">Alex</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="sam">Sam</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel className="text-xs text-muted-foreground">In</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={place.channel ?? "try"} onValueChange={(value) => onChange({ ...place, channel: value === "try" ? undefined : "general" })}>
          <DropdownMenuRadioItem value="try"><Hash aria-hidden className="size-3.5" />{channel}</DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="general"><Hash aria-hidden className="size-3.5" />general</DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** "Replying to camel", over the box until sent or dismissed. */
export function ReplyingTo({ author, text, onCancel }: { author: string; text: string; onCancel: () => void }) {
  return (
    <div className="mb-2 flex items-center gap-2 rounded-md bg-dc-embed px-3 py-1.5 text-xs text-dc-muted">
      <span className="min-w-0 flex-1 truncate">
        Replying to <span className="font-semibold text-dc-text">{author}</span>
        {text ? <span>: {text}</span> : null}
      </span>
      <button type="button" aria-label="Don't reply" onClick={onCancel} className="grid size-5 place-items-center rounded hover:bg-white/10 hover:text-dc-text">
        <X className="size-3.5" />
      </button>
    </div>
  );
}

/** A command's form, as Discord opens it: its fields, then Submit (the bot's interaction, with them). */
export function CommandForm({ command, modal, onSubmit, onClose }: { command: string; modal: CommandModal; onSubmit: (fields: Record<string, string>) => void; onClose: () => void }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const missing = modal.fields.some((field) => field.required !== false && !values[field.id]?.trim());
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{modal.title}</DialogTitle>
          <DialogDescription>{command}'s form, as Discord shows it.</DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (missing) return;
            onSubmit(values);
          }}
        >
          {modal.fields.map((field) => {
            const props = {
              id: `form-${field.id}`, value: values[field.id] ?? "", placeholder: field.placeholder, required: field.required !== false,
              minLength: field.min, maxLength: field.max,
              onChange: (event: { target: { value: string } }) => setValues((current) => ({ ...current, [field.id]: event.target.value })),
            };
            return (
              <div key={field.id} className="grid gap-1.5">
                <Label htmlFor={`form-${field.id}`}>{field.label}{field.required !== false ? <span className="text-destructive"> *</span> : null}</Label>
                {field.style === "paragraph" ? <Textarea {...props} rows={4} /> : <Input {...props} />}
              </div>
            );
          })}
          <DialogFooter>
            <Button type="button" variant="grey" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="blurple" disabled={missing}>Submit</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
