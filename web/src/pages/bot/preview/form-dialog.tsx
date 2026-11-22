import { useI18n as useMessageTranslation } from "@/i18n";
import { LoaderCircle, Paperclip, X } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, type CommandModal, type ModalFieldSpec, type PreviewFile } from "@/api";
import { errorText } from "@/api/queries";
import { Markdown } from "@/components/markdown";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { EmojiView, TEST_SERVER_PICKS } from "./message-parts";

import { T } from "@/i18n";

/** A form's answers, as the preview takes them: text and radio choices, chosen values, checkboxes, and files in field order. */
export interface FormAnswers {
  fields: Record<string, string>;
  selected: Record<string, string[]>;
  checked: Record<string, boolean>;
  files: PreviewFile[];
}

type Choice = { value: string; label: string; description?: string; emoji?: string; default?: boolean };

const kindOf = (field: ModalFieldSpec) => field.type ?? "input";
const choicesOf = (field: ModalFieldSpec): Choice[] =>
  field.options ?? (kindOf(field) in TEST_SERVER_PICKS ? TEST_SERVER_PICKS[kindOf(field) as keyof typeof TEST_SERVER_PICKS] : []);
const multiple = (field: ModalFieldSpec) => kindOf(field) === "checkboxes" || (field.max ?? 1) > 1;

/**
 * A form, as Discord opens it: a command's, or one a button opens. Each field as its kind (text, a select or the test
 * server's members, roles or channels, a radio group, checkboxes, a checkbox, files, or text it shows), then Submit.
 */
export function FormDialog({ modal, from, botId, onSubmit, onClose }: {
  modal: CommandModal;
  /** What opened it: "/mochi apply", or a button's label. */
  from: string;
  botId: string;
  onSubmit: (answers: FormAnswers) => void;
  onClose: () => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const inputs = modal.fields.filter((field) => kindOf(field) !== "text");
  const [text, setText] = useState<Record<string, string>>(() => Object.fromEntries(inputs.flatMap((field) => {
    const preset = kindOf(field) === "radio" ? field.options?.find((option) => option.default)?.value : field.value;
    return preset ? [[field.id, preset]] : [];
  })));
  const [selected, setSelected] = useState<Record<string, string[]>>(() => Object.fromEntries(inputs.flatMap((field) => {
    const presets = field.options?.filter((option) => option.default).map((option) => option.value) ?? [];
    return presets.length && kindOf(field) !== "radio" ? [[field.id, presets]] : [];
  })));
  const [checked, setChecked] = useState<Record<string, boolean>>(() => Object.fromEntries(inputs.filter((field) => kindOf(field) === "checkbox").map((field) => [field.id, !!field.default])));
  const [files, setFiles] = useState<Record<string, PreviewFile[]>>({});
  const [uploading, setUploading] = useState(0);
  const required = (field: ModalFieldSpec) => kindOf(field) !== "checkbox" && field.required !== false;
  const empty = (field: ModalFieldSpec) => {
    const kind = kindOf(field);
    if (kind === "input" || kind === "radio") return !text[field.id]?.trim();
    if (kind === "file") return !files[field.id]?.length;
    return !selected[field.id]?.length;
  };
  const missing = inputs.some((field) => required(field) && empty(field)) || uploading > 0;
  const fileFields = inputs.filter((field) => kindOf(field) === "file");
  const toggle = (field: ModalFieldSpec, value: string, on: boolean) =>
    setSelected((current) => {
      const list = (current[field.id] ?? []).filter((entry) => entry !== value);
      return { ...current, [field.id]: on ? [...list, value].slice(-(field.max ?? (kindOf(field) === "checkboxes" ? choicesOf(field).length : 1))) : list };
    });
  const upload = async (field: ModalFieldSpec, picked: File[]) => {
    setUploading((n) => n + picked.length);
    for (const file of picked) {
      try {
        const uploaded = await api.uploadPreviewFile(botId, file, { name: file.name });
        setFiles((current) => ({ ...current, [field.id]: [...(current[field.id] ?? []), uploaded].slice(-(field.max ?? 1)) }));
      } catch (error) {
        toast.error(errorText(error));
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-[440px]">
        <DialogHeader>
          <DialogTitle>{modal.title}</DialogTitle>
          <DialogDescription>{from}<T source={"'s form, as Discord shows it."} /></DialogDescription>
        </DialogHeader>
        <form
          className="grid gap-4"
          onSubmit={(event) => {
            event.preventDefault();
            if (missing) return;
            const ids = new Set(inputs.map((field) => field.id));
            onSubmit({
              fields: Object.fromEntries(Object.entries(text).filter(([id, value]) => ids.has(id) && value !== "")),
              selected: Object.fromEntries(inputs.filter((field) => !["input", "radio", "checkbox", "file"].includes(kindOf(field))).map((field) => [field.id, selected[field.id] ?? []])),
              checked,
              // One file field takes them all; several take one each, in order (as the preview reads them).
              files: fileFields.length === 1 ? files[fileFields[0]!.id] ?? [] : fileFields.flatMap((field) => files[field.id]?.slice(0, 1) ?? []),
            });
          }}
        >
          {modal.fields.map((field, index) => {
            const kind = kindOf(field);
            if (kind === "text") return <div key={index} className="text-sm text-foreground [&_h2]:text-base [&_h2]:font-semibold"><Markdown text={field.content ?? ""} /></div>;
            const id = `form-${field.id}`;
            const label = (
              <Label htmlFor={id}>
                {field.label}
                {required(field) ? <span className="text-destructive"> *</span> : null}
              </Label>
            );
            const description = field.description ? <p className="text-xs text-muted-foreground">{field.description}</p> : null;
            if (kind === "checkbox") {
              return (
                <label key={field.id} className="flex items-start gap-2 text-sm">
                  <input id={id} type="checkbox" className="mt-0.5 size-4 accent-[#5865f2]" checked={!!checked[field.id]} onChange={(event) => setChecked((current) => ({ ...current, [field.id]: event.target.checked }))} />
                  <span className="grid gap-0.5"><span className="font-medium">{field.label}</span>{description}</span>
                </label>
              );
            }
            let control;
            if (kind === "input") {
              const props = {
                id, value: text[field.id] ?? "", placeholder: field.placeholder, minLength: field.min, maxLength: field.max,
                onChange: (event: { target: { value: string } }) => setText((current) => ({ ...current, [field.id]: event.target.value })),
              };
              control = field.style === "paragraph" ? <Textarea {...props} rows={4} /> : <Input {...props} />;
            } else if (kind === "radio") {
              control = (
                <div role="radiogroup" aria-labelledby={id} className="grid gap-1.5">
                  {choicesOf(field).map((choice) => (
                    <label key={choice.value} className="flex items-center gap-2 text-sm">
                      <input type="radio" name={id} className="size-4 accent-[#5865f2]" checked={text[field.id] === choice.value} onChange={() => setText((current) => ({ ...current, [field.id]: choice.value }))} />
                      {choice.label}
                    </label>
                  ))}
                </div>
              );
            } else if (kind === "file") {
              control = <FilePicker id={id} field={field} files={files[field.id] ?? []} busy={uploading > 0} onPick={(picked) => void upload(field, picked)} onRemove={(gone) => setFiles((current) => ({ ...current, [field.id]: (current[field.id] ?? []).filter((file) => file.id !== gone) }))} />;
            } else if (multiple(field)) {
              control = (
                <div className="grid gap-1.5">
                  {choicesOf(field).map((choice) => (
                    <label key={choice.value} className="flex items-center gap-2 text-sm">
                      <input type="checkbox" className="size-4 accent-[#5865f2]" checked={selected[field.id]?.includes(choice.value) ?? false} onChange={(event) => toggle(field, choice.value, event.target.checked)} />
                      {choice.emoji ? <EmojiView emoji={choice.emoji} /> : null}
                      {choice.label}
                    </label>
                  ))}
                </div>
              );
            } else {
              control = (
                <Select value={selected[field.id]?.[0] ?? ""} onValueChange={(value) => setSelected((current) => ({ ...current, [field.id]: [value] }))}>
                  <SelectTrigger id={id} className="w-full"><SelectValue placeholder={field.placeholder ?? translateMessage("Make a selection")} /></SelectTrigger>
                  <SelectContent>
                    {choicesOf(field).map((choice) => (
                      <SelectItem key={choice.value} value={choice.value}>
                        <span className="inline-flex items-center gap-1.5">
                          {choice.emoji ? <EmojiView emoji={choice.emoji} /> : null}
                          <span>{choice.label}</span>
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              );
            }
            return <div key={field.id} className="grid gap-1.5">{label}{description}{control}</div>;
          })}
          <DialogFooter>
            <Button type="button" variant="grey" onClick={onClose}><T source={"Cancel"} /></Button>
            <Button type="submit" variant="blurple" disabled={missing}><T source={"Submit"} /></Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FilePicker({ id, field, files, busy, onPick, onRemove }: {
  id: string; field: ModalFieldSpec; files: PreviewFile[]; busy: boolean; onPick: (files: File[]) => void; onRemove: (id: string) => void;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const input = useRef<HTMLInputElement>(null);
  // Discord's picker filters by extension; a group (image, video, audio) as the browser knows it.
  const accept = field.fileTypes?.map((type) => (type.startsWith(".") ? type : `${type}/*`)).join(",");
  return (
    <div className="grid gap-1.5">
      {files.map((file) => (
        <div key={file.id} className="flex items-center gap-2 rounded-md border px-2 py-1 text-sm">
          <Paperclip aria-hidden className="size-3.5 shrink-0 text-muted-foreground" />
          <span className="min-w-0 flex-1 truncate">{file.name}</span>
          <button type="button" aria-label={translateMessage("Remove {value1}", { value1: file.name })} onClick={() => onRemove(file.id)} className="grid size-5 place-items-center rounded hover:bg-muted"><X className="size-3.5" /></button>
        </div>
      ))}
      <input ref={input} id={id} type="file" className="hidden" multiple={(field.max ?? 1) > 1} accept={accept} onChange={(event) => { onPick([...(event.target.files ?? [])]); event.target.value = ""; }} />
      <Button type="button" variant="grey" size="sm" className="justify-self-start" disabled={busy} onClick={() => input.current?.click()}>
        {busy ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <Paperclip aria-hidden className="size-3.5" />}
        {files.length ? translateMessage("Add another") : translateMessage("Choose a file")}
      </Button>
    </div>
  );
}
