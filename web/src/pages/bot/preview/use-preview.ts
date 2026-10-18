import { useCallback, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { api, type PreviewCall, type PreviewCallLine, type PreviewFile, type PreviewPlace, type PreviewRequest, type PreviewRun } from "@/api";
import { errorText } from "@/api/queries";
import type { FormAnswers } from "./form-dialog";
import { previewEntries, previewNames, type EntryWords, type LocalRun, type PreviewEntry } from "./preview-entries";

export type { PreviewEntry } from "./preview-entries";

/**
 * A bot's test channel: its runs as the server keeps them (the person's and camel-builder's), read once and then
 * followed (each read waits for news), while any page shows the channel. Kept per bot while the page is open.
 */

interface Store {
  runs: Map<number, PreviewRun>;
  rev: number;
  locals: LocalRun[];
  entries: PreviewEntry[];
  /** What mentions name: the test server's people, channels and roles, and what the bot made (previewNames). */
  names: Map<string, string>;
  words: EntryWords;
  listeners: Set<() => void>;
  /** Stops following, when the last page lets go. */
  stop?: () => void;
}

const stores = new Map<string, Store>();
function store(botId: string, words: EntryWords) {
  let found = stores.get(botId);
  if (!found) stores.set(botId, (found = { runs: new Map(), rev: 0, locals: [], entries: [], names: previewNames([]), words, listeners: new Set() }));
  return found;
}

function changed(target: Store) {
  target.entries = previewEntries([...target.runs.values()], target.locals, target.words);
  target.names = previewNames([...target.runs.values()]);
  for (const listener of target.listeners) listener();
}

function take(target: Store, runs: readonly PreviewRun[]) {
  for (const run of runs) {
    const kept = target.runs.get(run.seq);
    if (!kept || kept.rev <= run.rev) target.runs.set(run.seq, run);
  }
  changed(target);
}

/** Read what changed, then wait for more, until stopped; a failed read is tried again a little later. */
function follow(botId: string, target: Store) {
  const stopped = new AbortController();
  void (async () => {
    let waited = false;
    while (!stopped.signal.aborted) {
      try {
        const { runs, rev } = await api.previewRuns(botId, target.rev, { wait: waited, signal: stopped.signal });
        target.rev = Math.max(target.rev, rev);
        if (runs.length) take(target, runs);
        waited = true;
      } catch {
        if (stopped.signal.aborted) return;
        await new Promise((resolve) => setTimeout(resolve, 3_000));
      }
    }
  })();
  return () => stopped.abort();
}

let counter = 0;
const nextClientId = () => `c${Date.now().toString(36)}${(counter++).toString(36)}${Math.random().toString(36).slice(2, 6)}`;

export function usePreview(botId: string, words: EntryWords) {
  const target = store(botId, words);
  if (target.words.address !== words.address) {
    target.words = words;
    target.entries = previewEntries([...target.runs.values()], target.locals, words);
  }
  const subscribe = useCallback(
    (listener: () => void) => {
      target.listeners.add(listener);
      target.stop ??= follow(botId, target);
      return () => {
        target.listeners.delete(listener);
        if (!target.listeners.size) {
          target.stop?.();
          target.stop = undefined;
        }
      };
    },
    [botId, target],
  );
  const entries = useSyncExternalStore(subscribe, () => target.entries);
  const names = useSyncExternalStore(subscribe, () => target.names);

  const run = useCallback(
    async (request: PreviewRequest, label?: string, files?: readonly PreviewFile[]) => {
      const clientId = nextClientId();
      const shown = files?.map((file) => ({ name: file.name, contentType: file.contentType, size: file.size, url: file.url, ...(file.voice ? { voice: file.voice } : {}) }));
      target.locals = [...target.locals, { clientId, at: Date.now(), request, label, ...(shown?.length ? { files: shown } : {}) }];
      changed(target);
      try {
        take(target, [await api.preview(botId, { ...request, clientId })]);
      } catch (error) {
        toast.error(errorText(error));
      } finally {
        target.locals = target.locals.filter((local) => local.clientId !== clientId);
        changed(target);
      }
    },
    [botId, target],
  );

  return {
    entries,
    names,
    /** A message, with files uploaded for it (a voice message is one file and no text), maybe a reply, said by whom and where. */
    sendText: (content: string, files: readonly PreviewFile[] = [], extra: PreviewPlace & { replyTo?: string } = {}) =>
      run({ kind: "message", content, ...(files.length ? { attachments: files.map((file) => file.id) } : {}), ...extra }, undefined, files),
    /** A command; `files` (uploaded) fill its attachment options, in order. */
    sendCommand: (command: string, options: Record<string, string | number | boolean>, place: PreviewPlace = {}, files: readonly PreviewFile[] = []) =>
      run({ kind: "command", command, options, ...(files.length ? { attachments: files.map((file) => file.id) } : {}), ...place }, undefined, files),
    /**
     * A form, submitted: a command's (`customId` its name), or one a button opened (`modal` its name, `customId` and
     * `messageId` the button's); its file fields' uploads in order.
     */
    submitForm: (customId: string, answers: FormAnswers, place: PreviewPlace = {}, from: { modal?: string; messageId?: string } = {}) =>
      run({
        kind: "interaction", customId, fields: answers.fields,
        ...(Object.keys(answers.selected).length ? { selected: answers.selected } : {}), ...(Object.keys(answers.checked).length ? { checked: answers.checked } : {}),
        ...(answers.files.length ? { attachments: answers.files.map((file) => file.id) } : {}), ...from, ...place,
      }, undefined, answers.files),
    click: (customId: string, label: string, values?: string[], messageId?: string, place: PreviewPlace = {}) =>
      run({ kind: "interaction", customId, values, ...(messageId ? { messageId } : {}), ...place }, label),
    fire: (schedule: string) => run({ kind: "schedule", schedule }),
    /** Someone (you, or as Alex or Sam) joins or leaves the server. */
    member: (action: "join" | "leave", place: PreviewPlace = {}) => run({ kind: "member", action, ...(place.as ? { as: place.as } : {}) }),
    /** A reaction put on (or taken off) a message shown here, by whoever is picked. */
    react: (messageId: string, emoji: string, action: "add" | "remove", place: PreviewPlace = {}) => run({ kind: "reaction", messageId, emoji, action, ...place }),
    /** A message of someone's here, edited or deleted by them: as whoever said it, where they said it. */
    edit: (messageId: string, content: string, place: PreviewPlace = {}) => run({ kind: "messageEdited", messageId, content, ...place }),
    remove: (messageId: string, place: PreviewPlace = {}) => run({ kind: "messageDeleted", messageId, ...place }),
    /** Something said in voice channel Lounge (a bot that listens), by whoever is picked. */
    say: (content: string, place: PreviewPlace = {}) => run({ kind: "speech", content, ...(place.as && place.as !== "pip" ? { as: place.as } : {}) }),
    /** What a live voice test's call heard: a speech run here, as the others (its answer is said in the call). */
    async heard(session: string, text: string, as?: "alex" | "sam"): Promise<PreviewRun | null> {
      try {
        const ran = await api.voiceTestHeard(botId, session, { text, ...(as ? { as } : {}) });
        take(target, [ran]);
        return ran;
      } catch (error) {
        toast.error(errorText(error));
        return null;
      }
    },
    /** A simulated voice call: its lines show here as they run (followed); answers its timeline, or null when it failed. */
    async call(lines: PreviewCallLine[]): Promise<PreviewCall | null> {
      try {
        const call = await api.previewCall(botId, lines);
        take(target, (await api.previewRuns(botId, target.rev)).runs);
        return call;
      } catch (error) {
        toast.error(errorText(error));
        return null;
      }
    },
    async reset() {
      try {
        await api.resetPreview(botId);
        take(target, (await api.previewRuns(botId, target.rev)).runs);
      } catch (error) {
        toast.error(errorText(error));
      }
    },
  };
}
