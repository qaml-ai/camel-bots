import { translate as translateText } from "@/i18n";
import { useI18n as useMessageTranslation } from "@/i18n";
import { LoaderCircle, Mic, Paperclip, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import type { PreviewFile } from "@/api";
import { errorText } from "@/api/queries";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

import { useI18n } from "@/i18n";
/**
 * Files for a message in the test channel: picked, pasted or dropped, uploaded at once (kept a week, 20 MB each, 10
 * a message, as on Discord), shown above the box until sent; and voice messages, recorded here and sent as one.
 */

const MAX_FILES = 10;
const MAX_BYTES = 20 * 1024 * 1024;
const MAX_VOICE_SECONDS = 1200;

export interface Staged<F = PreviewFile> {
  key: string;
  name: string;
  file?: F;
  failed?: string;
}

let counter = 0;

export function useStaged<F = PreviewFile>(upload: (file: File) => Promise<F>) {
  const [staged, setStaged] = useState<Staged<F>[]>([]);
  const count = useRef(0);
  count.current = staged.length;
  const add = useCallback(
    (files: readonly File[]) => {
      for (const file of files) {
        if (count.current >= MAX_FILES) {
          toast.error(translateText("A message has {value1} files at most, as on Discord.", { value1: String(MAX_FILES) }));
          return;
        }
        if (file.size > MAX_BYTES) {
          toast.error(translateText("{value1} is over 20 MB, the most a file can be on Discord.", { value1: String(file.name) }));
          continue;
        }
        const key = `f${counter++}`;
        count.current++;
        setStaged((list) => [...list, { key, name: file.name }]);
        upload(file).then(
          (uploaded) => setStaged((list) => list.map((entry) => (entry.key === key ? { ...entry, file: uploaded } : entry))),
          (error) => setStaged((list) => list.map((entry) => (entry.key === key ? { ...entry, failed: errorText(error) } : entry))),
        );
      }
    },
    [upload],
  );
  return {
    staged,
    add,
    remove: (key: string) => setStaged((list) => list.filter((entry) => entry.key !== key)),
    clear: () => setStaged([]),
    /** Everything picked is uploaded, and something is. */
    ready: staged.length > 0 && staged.every((entry) => entry.file),
    files: staged.flatMap((entry) => (entry.file ? [entry.file] : [])),
  };
}

export function AttachButton({ onFiles, disabled, label = "Attach files" }: { onFiles: (files: File[]) => void; disabled?: boolean; label?: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const input = useRef<HTMLInputElement>(null);
  return (
    <>
      <button type="button" aria-label={label} disabled={disabled} onClick={() => input.current?.click()} className="grid size-6 shrink-0 place-items-center rounded-full bg-dc-muted/25 text-dc-text hover:bg-dc-muted/40 disabled:opacity-40">
        <Paperclip className="size-3.5" />
      </button>
      <input
        ref={input}
        type="file"
        multiple
        hidden
        aria-label={label === "Attach files" ? translateMessage("Files to attach") : translateMessage("{value1}: files", { value1: label })}
        onChange={(event) => {
          onFiles([...(event.target.files ?? [])]);
          event.target.value = "";
        }}
      />
    </>
  );
}

/** The files picked for the next message: each uploading, ready, or why it didn't upload, with a way to take it off. */
export function StagedFiles({ staged, onRemove }: { staged: readonly Staged<unknown>[]; onRemove: (key: string) => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  if (!staged.length) return null;
  return (
    <ul aria-label={t("Files to send")} className="mb-2 flex flex-wrap gap-2">
      {staged.map((entry) => (
        <li key={entry.key} className={cn("flex max-w-[240px] items-center gap-1.5 rounded-md border bg-dc-embed py-1 pr-1 pl-2 text-xs", entry.failed ? "border-destructive/60" : "border-input")}>
          {entry.file ? <Paperclip aria-hidden className="size-3.5 shrink-0 text-dc-muted" /> : entry.failed ? null : <LoaderCircle aria-label={t("Uploading")} className="size-3.5 shrink-0 animate-spin text-dc-muted" />}
          <Tip text={entry.failed ?? entry.name} cut={!entry.failed} describe={false}><span className="truncate text-dc-text">{entry.name}</span></Tip>
          {entry.failed ? <span className="sr-only">{entry.failed}</span> : null}
          <button type="button" aria-label={translateMessage("Remove {value1}", { value1: entry.name })} onClick={() => onRemove(entry.key)} className="grid size-5 shrink-0 place-items-center rounded text-dc-muted hover:bg-white/10 hover:text-dc-text">
            <X className="size-3.5" />
          </button>
        </li>
      ))}
    </ul>
  );
}

/** The recording types a browser may make, Discord's own (Ogg Opus) first. */
const RECORDING_TYPES = ["audio/ogg;codecs=opus", "audio/webm;codecs=opus", "audio/webm", "audio/mp4"];

/**
 * Record a voice message: once to start, again to stop and send it (with its length, as Discord's voice messages have);
 * Escape or × cancels. Hidden where the browser can't record.
 */
export function VoiceButton({ onRecorded, disabled }: { onRecorded: (file: File, seconds: number) => void; disabled?: boolean }) {
  const { t } = useI18n();
  const [recording, setRecording] = useState<{ recorder: MediaRecorder; started: number; cancelled: boolean } | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const supported = typeof window !== "undefined" && "MediaRecorder" in window && !!navigator.mediaDevices?.getUserMedia;

  useEffect(() => {
    if (!recording) return;
    const timer = setInterval(() => {
      const seconds = (Date.now() - recording.started) / 1000;
      setElapsed(seconds);
      if (seconds >= MAX_VOICE_SECONDS) recording.recorder.stop();
    }, 250);
    return () => clearInterval(timer);
  }, [recording]);

  if (!supported) return null;
  const start = async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (error) {
      toast.error(translateText("Can't record: {value1}", { value1: String(errorText(error)) }));
      return;
    }
    const mimeType = RECORDING_TYPES.find((type) => MediaRecorder.isTypeSupported(type));
    const recorder = new MediaRecorder(stream, mimeType ? { mimeType } : undefined);
    const chunks: Blob[] = [];
    const state = { recorder, started: Date.now(), cancelled: false };
    recorder.ondataavailable = (event) => chunks.push(event.data);
    recorder.onstop = () => {
      for (const track of stream.getTracks()) track.stop();
      setRecording(null);
      setElapsed(0);
      const seconds = Math.max(0.1, Math.round(((Date.now() - state.started) / 1000) * 10) / 10);
      if (state.cancelled || !chunks.length) return;
      const type = recorder.mimeType || mimeType || "audio/webm";
      const extension = type.includes("ogg") ? "ogg" : type.includes("mp4") ? "m4a" : "webm";
      onRecorded(new File(chunks, `voice-message.${extension}`, { type: type.split(";")[0] }), seconds);
    };
    recorder.start();
    setRecording(state);
  };
  const stop = (cancel = false) => {
    if (!recording) return;
    recording.cancelled = cancel;
    recording.recorder.stop();
  };

  return recording ? (
    <span className="flex shrink-0 items-center gap-1" onKeyDown={(event) => event.key === "Escape" && stop(true)}>
      <span className="flex items-center gap-1 text-xs text-destructive tabular-nums" aria-live="polite">
        <span aria-hidden className="size-2 animate-pulse rounded-full bg-destructive" />
        {Math.floor(elapsed / 60)}:{String(Math.floor(elapsed % 60)).padStart(2, "0")}
      </span>
      <button type="button" aria-label={t("Cancel the voice message")} onClick={() => stop(true)} className="grid size-7 place-items-center rounded-md text-dc-muted hover:text-dc-text">
        <X className="size-4" />
      </button>
      <button type="button" aria-label={t("Stop and send the voice message")} onClick={() => stop()} autoFocus className="grid size-7 place-items-center rounded-md bg-destructive/20 text-destructive hover:bg-destructive/30">
        <Square className="size-3.5 fill-current" />
      </button>
    </span>
  ) : (
    <button type="button" aria-label={t("Record a voice message")} disabled={disabled} onClick={() => void start()} className="grid size-8 shrink-0 place-items-center rounded-md text-dc-muted hover:text-dc-text disabled:opacity-40">
      <Mic className="size-4" />
    </button>
  );
}
