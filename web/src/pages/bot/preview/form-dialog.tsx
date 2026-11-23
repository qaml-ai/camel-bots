import { useI18n as useMessageTranslation } from "@/i18n";
import { LoaderCircle, Paperclip, X } from "lucide-react";
import { useRef, useState } from "react";
import { toast } from "sonner";
import { api, type CommandModal, type ModalFieldSpec, type PreviewFile } from "@/api";
import { errorText } from "@/api/queries";
import { Markdown } from "@/components/markdown";
import { Checkbox, CheckboxGroup, RadioGroup, Select } from "@/components/discord/controls";
import { modalBody, modalContent, modalFooter } from "@/components/discord/modal";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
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
 * Discord's form, as the dashboard draws it too (page/modal.tsx): a label 16px and bold (a red star on a must), its
 * words 14px under it, then the field 8px lower. Text boxes and selects in the field's fill, 40px tall, radius 8px.
 * Radio and check box choices are the shared groups' `boxed` rows, as Discord's modals draw them.
 * Whole class names below: Tailwind finds them by reading this file.
 */
const BOX = "h-10 rounded-[8px] border-input bg-dc-field px-3 text-base md:text-base dark:bg-dc-field aria-invalid:border-dc-red-text";

/** The first control in a field's box: its text box, select, first choice, or file button (not the hidden file input). */
const CONTROL = "input:not([type=file]):not([tabindex='-1']):not([aria-hidden='true']), textarea, button";

/**
 * A form, as Discord opens it: a command's, or one a button opens. Each field as its kind (text, a select or the test
 * server's members, roles or channels, a radio group, checkboxes, a checkbox, files, or text it shows), then Submit.
 */
export function FormDialog({ modal, from, botId, onSubmit, onClose }: {
  modal: CommandModal;
  /** What opened it: "/mochi apply", or a button's label in quotes (“Apply”). */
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
  // What stops a field from being sent, as Discord says it: Submit stays on, and pressing it with something missing
  // says so under that field's label and focuses the first. From then on each line goes as its field is put right.
  const [tried, setTried] = useState(false);
  const problemOf = (field: ModalFieldSpec): string | undefined => {
    const kind = kindOf(field);
    if (kind === "checkbox") return undefined;
    if (empty(field)) return required(field) ? translateMessage("This field is required") : undefined;
    if (!field.min || kind === "radio") return undefined;
    // A text box's `min` is its fewest characters; a list's or a file field's, its fewest picks.
    if (kind === "input") return [...(text[field.id] ?? "")].length < field.min ? translateMessage("Use at least {count} characters.", { count: field.min }) : undefined;
    const picked = (kind === "file" ? files[field.id] : selected[field.id])?.length ?? 0;
    return picked < field.min ? translateMessage("Pick at least {count}.", { count: field.min }) : undefined;
  };
  const fileFields = inputs.filter((field) => kindOf(field) === "file");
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
      <DialogContent className={cn(modalContent(true), "sm:max-w-[440px]")}>
        <div className="px-6 pt-[22px] pr-[52px] max-sm:px-4 max-sm:pt-5 max-sm:pr-12">
          <DialogTitle className="text-xl leading-tight font-semibold text-dc-strong">{modal.title}</DialogTitle>
          <DialogDescription className="mt-1.5 text-sm text-muted-foreground">{translateMessage("{from} opens this form in Discord.", { from })}</DialogDescription>
        </div>
        <form
          className="flex min-h-0 flex-1 flex-col"
          // Our own lines say what's wrong, never the browser's bubble.
          noValidate
          onSubmit={(event) => {
            event.preventDefault();
            if (uploading > 0) return;
            const wrong = inputs.find((field) => problemOf(field));
            if (wrong) {
              setTried(true);
              event.currentTarget.querySelector<HTMLElement>(`[data-field="${CSS.escape(wrong.id)}"]`)?.querySelector<HTMLElement>(CONTROL)?.focus();
              return;
            }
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
          <div className={modalBody}>
            {modal.fields.map((field, index) => {
              const kind = kindOf(field);
              if (kind === "text") return <div key={index} className="text-sm text-foreground [&_h2]:text-base [&_h2]:font-semibold"><Markdown text={field.content ?? ""} /></div>;
              const id = `form-${field.id}`;
              const problem = tried ? problemOf(field) : undefined;
              const problemId = problem ? `${id}-problem` : undefined;
              // What a screen reader says after the name: the field's words, then what's wrong.
              const note = [field.description ? `${id}-note` : "", problemId ?? ""].filter(Boolean).join(" ") || undefined;
              if (kind === "checkbox") {
                return (
                  <Checkbox
                    key={field.id}
                    id={id}
                    label={<span className="font-semibold text-dc-strong">{field.label}</span>}
                    description={field.description}
                    checked={!!checked[field.id]}
                    onCheckedChange={(on) => setChecked((current) => ({ ...current, [field.id]: on }))}
                    className="gap-3 text-base leading-5"
                  />
                );
              }
              // A group (radios, check boxes) is named by its label; a field by its label's htmlFor.
              const group = kind === "radio" || kind === "checkboxes";
              const label = (
                <label id={`${id}-label`} htmlFor={group ? undefined : id} className="text-base leading-5 font-semibold text-dc-strong">
                  {field.label}
                  {required(field) ? <span className="text-dc-red-text"> *</span> : null}
                </label>
              );
              const choices = choicesOf(field).map((choice) => ({ value: choice.value, label: choice.label, description: choice.description }));
              // A select's choices may have an emoji (Unicode, or a server's `<:name:id>`), before the label in the list and the field.
              const selectChoices = choicesOf(field).map((choice, at) => ({ ...choices[at]!, icon: choice.emoji ? <EmojiView emoji={choice.emoji} /> : undefined }));
              const placeholder = field.placeholder ?? translateMessage("Make a selection");
              let control;
              if (kind === "input") {
                const props = {
                  id, value: text[field.id] ?? "", placeholder: field.placeholder, minLength: field.min, maxLength: field.max, "aria-describedby": note, "aria-invalid": problem ? true : undefined,
                  onChange: (event: { target: { value: string } }) => setText((current) => ({ ...current, [field.id]: event.target.value })),
                };
                control = field.style === "paragraph" ? <Textarea {...props} rows={4} className={cn(BOX, "h-auto min-h-[88px] resize-none py-2.5")} /> : <Input {...props} className={BOX} />;
              } else if (kind === "radio") {
                control = (
                  <RadioGroup
                    name={id}
                    aria-labelledby={`${id}-label`}
                    aria-describedby={note}
                    value={text[field.id] ?? ""}
                    choices={choices}
                    onChange={(value) => setText((current) => ({ ...current, [field.id]: value }))}
                    variant="boxed"
                  />
                );
              } else if (kind === "file") {
                control = <FilePicker id={id} describedBy={note} field={field} files={files[field.id] ?? []} busy={uploading > 0} onPick={(picked) => void upload(field, picked)} onRemove={(gone) => setFiles((current) => ({ ...current, [field.id]: (current[field.id] ?? []).filter((file) => file.id !== gone) }))} />;
              } else if (kind === "checkboxes") {
                control = (
                  <CheckboxGroup
                    aria-labelledby={`${id}-label`}
                    aria-describedby={note}
                    variant="boxed"
                    value={selected[field.id] ?? []}
                    choices={choices}
                    onChange={(values) => setSelected((current) => ({ ...current, [field.id]: values.slice(-(field.max ?? choices.length)) }))}
                  />
                );
              } else if (multiple(field)) {
                control = (
                  <Select
                    multiple
                    id={id}
                    size="lg"
                    value={selected[field.id] ?? []}
                    choices={selectChoices}
                    max={field.max}
                    placeholder={placeholder}
                    required={required(field)}
                    invalid={!!problem}
                    aria-labelledby={`${id}-label`}
                    describedBy={note}
                    onChange={(values) => setSelected((current) => ({ ...current, [field.id]: values }))}
                  />
                );
              } else {
                control = (
                  <Select
                    id={id}
                    size="lg"
                    value={selected[field.id]?.[0] ?? ""}
                    choices={selectChoices}
                    placeholder={placeholder}
                    required={required(field)}
                    invalid={!!problem}
                    describedBy={note}
                    onChange={(value) => setSelected((current) => ({ ...current, [field.id]: [value] }))}
                  />
                );
              }
              return (
                <div key={field.id} data-field={field.id} className="grid min-w-0 gap-2">
                  <div className="grid gap-0.5">
                    {label}
                    {field.description ? <p id={`${id}-note`} className="text-sm leading-[18px] text-muted-foreground">{field.description}</p> : null}
                    {problem ? <p id={problemId} className="text-sm leading-[18px] text-dc-red-text">{problem}</p> : null}
                  </div>
                  {control}
                </div>
              );
            })}
          </div>
          <div className={modalFooter}>
            <Button type="button" variant="text-link" className="px-3" onClick={onClose}><T source={"Cancel"} /></Button>
            <Button type="submit" variant="blurple" disabled={uploading > 0}><T source={"Submit"} /></Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function FilePicker({ id, describedBy, field, files, busy, onPick, onRemove }: {
  id: string; describedBy?: string; field: ModalFieldSpec; files: PreviewFile[]; busy: boolean; onPick: (files: File[]) => void; onRemove: (id: string) => void;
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
      <Button type="button" variant="grey" size="sm" className="justify-self-start" disabled={busy} aria-describedby={describedBy} onClick={() => input.current?.click()}>
        {busy ? <LoaderCircle aria-hidden className="size-3.5 animate-spin" /> : <Paperclip aria-hidden className="size-3.5" />}
        {files.length ? translateMessage("Add another") : translateMessage("Choose a file")}
      </Button>
    </div>
  );
}
