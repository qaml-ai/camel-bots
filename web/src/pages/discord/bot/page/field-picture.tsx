import { useEffect, useId, useRef, useState, type ClipboardEvent, type DragEvent } from "react";
import { ImagePlus, Trash2 } from "lucide-react";
import { Popover } from "radix-ui";
import { ApiError } from "@/api/types";
import type { PagePicture } from "@/api/pages";
import { pictureBlob } from "@/lib/image";
import { cn } from "@/lib/utils";
import { usePageHost, type PictureList } from "./host";
import { isPictureId, pictureSrc, usePictureLinks } from "./pictures";

/**
 * Kit 5's picture field (`<Field type="picture">`, spec-pictures.md, "The field"): the method gets a picture's id, or
 * nothing when the field is empty.
 *
 * - Empty: a dashed drop area, "Upload a picture": press it to pick a file, drop one on it, or paste one while it has
 *   the focus. Under it, "or pick one this server has" opens the server's pictures.
 * - Uploading: the picture as it will look, faded, a bar of how much has gone, then "Checking the picture…" while the
 *   server redraws and checks it. The field holds `PICTURE_PENDING` meanwhile, so the form says to wait and sends nothing.
 * - Filled: the picture (at most 320 by 180, its shape kept), Change (the server's pictures, uploading another first
 *   among them) and Remove (the field is emptied; the picture stays the server's).
 * - The server's pictures: a popover with a grid of them, newest first, each with a bin that asks first ("Remove this
 *   picture? Messages already posted keep it.") and removes it from the server, and how many of its most it holds
 *   ("12 of 50").
 * - Off (the server keeps uploads off: `pictures: false`, a 503 `pictures_off`, or a host with no pictures): "Picture
 *   upload isn't on yet." and no button.
 *
 * Every picture is shrunk on a canvas first, to 2,048 px at most (lib/image.ts), and loads from its signed link on the
 * page's picture host only (pictures.tsx). What the server says no with (a picture it can't use, too many, too fast)
 * is said under the field, in its words.
 */

/** What a picture field holds while its picture uploads: nothing is sent, and the form asks to wait. */
export const PICTURE_PENDING = "pic:uploading";

/** A picture as drawn: its link, and its size when the server said it (else it takes its own once it loads). */
interface Shown { url: string; width?: number; height?: number }
type Upload = { phase: "sending" | "checking"; fraction: number; preview: Shown | null };

/**
 * A picture at most 320 by 180, its shape kept: a box of its size when the server said it (nothing moves as it loads),
 * else the picture's own once loaded; a 320 by 180 place while its link can't be had.
 */
function Picture({ shown, faded = false }: { shown: Shown | null; faded?: boolean }) {
  const known = shown?.width && shown.height ? { width: shown.width, height: shown.height } : null;
  const scale = known ? Math.min(1, 320 / Math.max(1, known.width), 180 / Math.max(1, known.height)) : 1;
  const size = known ? { width: Math.max(1, Math.round(known.width * scale)), height: Math.max(1, Math.round(known.height * scale)) } : shown ? null : { width: 320, height: 180 };
  return <div className={cn("dash-picture-img", faded && "is-faded", !shown && "is-ph", shown && !known && "is-natural")} style={size ? { width: size.width, aspectRatio: `${size.width} / ${size.height}` } : undefined}>
    {shown ? <img src={shown.url} alt="" draggable={false} decoding="async" referrerPolicy="no-referrer" /> : <ImagePlus aria-hidden="true" />}
  </div>;
}

/** About as tall as the server's pictures open under their button: the popover's 440px, its 6px off it and 8px of edge. */
const MENU_ROOM = 440 + 6 + 8;
/**
 * Kit 5, round 3 (critic 1): the server's pictures open under the button that opens them, so the field they fill
 * stays in view. With too little room under it, what holds the field scrolls first, as far as it can without taking
 * the field's own top out of view; only with no room after that does the list open over it.
 */
export function makeRoomBelow(at: HTMLElement, height = MENU_ROOM, view: Pick<Window, "innerHeight"> = window) {
  const box = at.getBoundingClientRect();
  const lacks = box.bottom + height - view.innerHeight;
  if (lacks <= 0) return 0;
  for (let scroller = at.parentElement; scroller; scroller = scroller.parentElement) {
    const style = getComputedStyle(scroller);
    if (!/(auto|scroll)/.test(style.overflowY) || scroller.scrollHeight <= scroller.clientHeight) continue;
    const top = Math.max(0, scroller.getBoundingClientRect().top);
    const by = Math.floor(Math.min(lacks, box.top - top - 16, scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop));
    if (by > 0) scroller.scrollTop += by;
    return Math.max(0, by);
  }
  return 0;
}

export function PictureField({ id, labelId, value, busy, invalid, describedBy, onChange }: {
  id: string; labelId: string; value: string; busy: boolean; invalid?: boolean; describedBy?: string; onChange: (next: string) => void;
}) {
  const host = usePageHost();
  const { t, pictureHost } = host;
  const source = host.pictures;
  const links = usePictureLinks();
  const [off, setOff] = useState(false);
  const [open, setOpen] = useState(false);
  const [over, setOver] = useState(false);
  const [upload, setUpload] = useState<Upload | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // Pictures this field uploaded or was given from the list: shown at once, before any answer signs them.
  const [known, setKnown] = useState<Record<string, Shown>>({});
  const picker = useRef<HTMLInputElement>(null);
  // The button that opens the server's pictures (Change, or "or pick one this server has"): room is made under it.
  const opener = useRef<HTMLButtonElement>(null);
  const openList = (next: boolean) => {
    if (next && busy) return;
    if (next && opener.current) makeRoomBelow(opener.current);
    setOpen(next);
  };
  const live = useRef(true);
  useEffect(() => { live.current = true; return () => { live.current = false; }; }, []);
  const filled = isPictureId(value);
  const signed = filled ? pictureSrc(links[value], pictureHost) : null;
  // The list is asked for when it opens, or when the field holds a picture no answer has signed a link for.
  const list = source?.useList(open || (filled && !signed && !known[value])) ?? null;
  const listed = filled ? list?.list?.pictures.find(one => one.id === value) : undefined;
  const shown: Shown | null = !filled ? null : known[value] ?? (listed && pictureSrc(listed.url, pictureHost) ? { url: listed.url, width: listed.width, height: listed.height } : null)
    ?? (signed ? { url: signed } : null);
  const switchedOff = off || !source || !source.on || (list?.error instanceof ApiError && list.error.code === "pictures_off");
  const errorId = `${id}-upload-problem`;

  const send = async (file: File) => {
    if (!source || busy || upload) return;
    setProblem(null);
    setOpen(false);
    const before = value;
    let shrunk: Awaited<ReturnType<typeof pictureBlob>>;
    try { shrunk = await pictureBlob(file); } catch (error) { setProblem(error instanceof Error ? error.message : t("The picture didn't upload. Try again.")); return; }
    const { blob } = shrunk;
    const local = typeof URL.createObjectURL === "function" ? URL.createObjectURL(blob) : null;
    const preview = local ? { url: local, width: shrunk.width, height: shrunk.height } : null;
    setUpload({ phase: "sending", fraction: 0, preview });
    onChange(PICTURE_PENDING);
    let done: PagePicture | null = null;
    try {
      done = await source.upload(blob, fraction => { if (live.current) setUpload(old => (old ? { ...old, phase: fraction >= 1 ? "checking" : "sending", fraction } : old)); });
    } catch (error) {
      if (live.current && error instanceof ApiError && error.code === "pictures_off") setOff(true);
      // The server's own words for a picture it won't take (a 4xx, "lots of uploads"); ours for anything else.
      else if (live.current) setProblem(error instanceof ApiError && error.status >= 400 && error.status !== 500 && error.code !== "bad_answer" && error.message ? error.message : t("The picture didn't upload. Try again."));
    } finally {
      if (local) URL.revokeObjectURL(local);
    }
    // Round 3 (code review): the form's value is settled even when the field went meanwhile (a `showIf` hid it), so it
    // never stays "uploading" with no upload left to end it: the new picture, or what it held before.
    if (!live.current) { onChange(done?.id ?? before); return; }
    setUpload(null);
    if (done && pictureSrc(done.url, pictureHost)) {
      setKnown(old => ({ ...old, [done.id]: { url: done.url, width: done.width, height: done.height } }));
      onChange(done.id);
    } else if (done) onChange(done.id);
    else onChange(before);
  };
  const choose = (files: FileList | null | undefined) => { const file = files?.[0]; if (file) void send(file); };
  const drop = {
    onDragOver: (event: DragEvent) => { if (!event.dataTransfer.types.includes("Files")) return; event.preventDefault(); setOver(true); },
    onDragLeave: () => setOver(false),
    onDrop: (event: DragEvent) => { event.preventDefault(); setOver(false); choose(event.dataTransfer.files); },
    // A picture pasted while the field has the focus.
    onPaste: (event: ClipboardEvent) => { const file = [...event.clipboardData.files].find(one => one.type.startsWith("image/")); if (file) { event.preventDefault(); void send(file); } },
  };
  const pick = () => { if (!busy && !upload) picker.current?.click(); };
  const fileInput = <input ref={picker} type="file" accept="image/png,image/jpeg,image/webp,image/gif" className="sr-only" tabIndex={-1} aria-hidden="true"
    onChange={event => { choose(event.target.files); event.target.value = ""; }} />;
  const said = problem ? <p id={errorId} role="alert" className="dash-error">{problem}</p> : null;
  const described = [describedBy, problem ? errorId : ""].filter(Boolean).join(" ") || undefined;

  // Off, a picture already set still shows (when it has a link), as a setting that can't be changed shows its value:
  // without Change or Remove, the words under it. The form doesn't ask for one meanwhile (actions.tsx, `loose`).
  if (switchedOff) return shown ? <div className="dash-picture">
    <Picture shown={shown} />
    <p id={id} className="dash-picture-off">{t("Picture upload isn't on yet.")}</p>
  </div> : <p id={id} className="dash-picture-off">{t("Picture upload isn't on yet.")}</p>;

  const pickerList = <ServerPictures open={open} onOpenChange={setOpen} value={value} list={list} busy={busy}
    onPick={picture => { setKnown(old => ({ ...old, [picture.id]: { url: picture.url, width: picture.width, height: picture.height } })); onChange(picture.id); setProblem(null); setOpen(false); }}
    onUpload={() => { setOpen(false); pick(); }}
    onRemoved={removed => { if (value === removed) onChange(""); }} />;

  if (upload) return <div className="dash-picture" aria-busy="true">
    <Picture shown={upload.preview} faded />
    <div className="dash-picture-progress">
      <span className="dash-picture-progress-words" role="status">{upload.phase === "checking" ? t("Checking the picture…") : t("Uploading…")}</span>
      <span className={cn("dash-picture-bar", upload.phase === "checking" && "is-checking")} role="progressbar" aria-labelledby={labelId}
        aria-valuemin={0} aria-valuemax={100} aria-valuenow={upload.phase === "checking" ? undefined : Math.round(upload.fraction * 100)}>
        <span style={{ width: `${upload.phase === "checking" ? 100 : Math.round(upload.fraction * 100)}%` }} />
      </span>
    </div>
  </div>;

  if (filled) return <div className="dash-picture" {...drop}>
    {fileInput}
    <Picture shown={shown} />
    <div className="dash-picture-acts">
      <Popover.Root open={open} onOpenChange={openList}>
        <Popover.Trigger asChild>
          <button ref={opener} id={id} type="button" className="dash-picture-btn dash-focus" aria-labelledby={`${labelId} ${id}`} aria-haspopup="dialog" aria-expanded={open} aria-describedby={described} aria-invalid={invalid || undefined} aria-disabled={busy || undefined}>{t("Change")}</button>
        </Popover.Trigger>
        {pickerList}
      </Popover.Root>
      {/* The field is emptied, and the focus goes to its upload button, which takes the field's id. */}
      <button type="button" className="dash-picture-btn is-quiet dash-focus" aria-disabled={busy || undefined}
        onClick={() => { if (busy) return; setProblem(null); onChange(""); requestAnimationFrame(() => document.getElementById(id)?.focus()); }}>{t("Remove")}</button>
    </div>
    {said}
  </div>;

  return <div className="dash-picture">
    {fileInput}
    <div className={cn("dash-picture-drop", over && "is-over", invalid && "is-invalid")} {...drop}>
      <ImagePlus aria-hidden="true" className="dash-picture-drop-icon" />
      {/* Named by the field's label and its own words ("Banner Upload a picture"): the label's `for` alone would name it "Banner". */}
      <button id={id} type="button" className="dash-picture-upload" aria-labelledby={`${labelId} ${id}`} aria-describedby={described} aria-invalid={invalid || undefined} aria-disabled={busy || undefined} onClick={pick}>{t("Upload a picture")}</button>
      <span className="dash-picture-kinds">{t("PNG, JPG, WebP or GIF")}</span>
      <Popover.Root open={open} onOpenChange={openList}>
        <Popover.Trigger asChild>
          <button ref={opener} type="button" className="dash-picture-link dash-focus" aria-haspopup="dialog" aria-expanded={open} aria-disabled={busy || undefined}>{t("or pick one this server has")}</button>
        </Popover.Trigger>
        {pickerList}
      </Popover.Root>
    </div>
    {said}
  </div>;
}

/**
 * The server's pictures (a popover from the field): how many of its most it holds, the grid, newest first, an
 * upload's place first in it, and each picture's bin, which asks first in the popover itself.
 */
function ServerPictures({ open, value, list, busy, onPick, onUpload, onRemoved }: {
  open: boolean; onOpenChange: (open: boolean) => void; value: string; list: PictureList | null; busy: boolean;
  onPick: (picture: PagePicture) => void; onUpload: () => void; onRemoved: (id: string) => void;
}) {
  const host = usePageHost();
  const { t, locale, pictureHost } = host;
  const [asking, setAsking] = useState<PagePicture | null>(null);
  const [removing, setRemoving] = useState(false);
  const [failed, setFailed] = useState(false);
  const askId = useId();
  useEffect(() => { if (!open) { setAsking(null); setFailed(false); } }, [open]);
  const pictures = list?.list?.pictures ?? [];
  const count = list?.list ? t("{used} of {max}", { used: new Intl.NumberFormat(locale).format(list.list.used), max: new Intl.NumberFormat(locale).format(list.list.max) }) : null;
  const remove = async (picture: PagePicture) => {
    if (!host.pictures || removing) return;
    setRemoving(true);
    setFailed(false);
    try {
      await host.pictures.remove(picture.id);
      onRemoved(picture.id);
      setAsking(null);
    } catch {
      setFailed(true);
    } finally {
      setRemoving(false);
    }
  };
  return <Popover.Portal>
    <Popover.Content className="dash-pick-menu dash-picture-menu" align="start" sideOffset={6} collisionPadding={16} aria-label={t("Pick a picture")}
      onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).querySelector<HTMLElement>("button")?.focus({ preventScroll: true }); }}>
      <div className="dash-picture-menu-head">
        <span className="dash-picture-menu-title">{t("Pick a picture")}</span>
        {count ? <span className="dash-picture-count">{count}</span> : null}
      </div>
      {asking ? <div className="dash-picture-ask" role="alertdialog" aria-labelledby={askId}>
        <div className="dash-picture-ask-top">
          {pictureSrc(asking.url, pictureHost) ? <img src={asking.url} alt="" className="dash-picture-ask-img" referrerPolicy="no-referrer" /> : null}
          <p id={askId} className="dash-picture-ask-words">{t("Remove this picture? Messages already posted keep it.")}</p>
        </div>
        {failed ? <p role="alert" className="dash-error">{t("Couldn't remove it. Try again.")}</p> : null}
        <div className="dash-picture-ask-acts">
          <button type="button" className="dash-picture-btn dash-focus" onClick={() => setAsking(null)}>{t("Cancel")}</button>
          <button type="button" className="dash-picture-btn is-danger dash-focus" aria-busy={removing || undefined} onClick={() => void remove(asking)}>{t("Remove")}</button>
        </div>
      </div> : <div className="dash-picture-grid" role="list">
        <div role="listitem" className="dash-picture-tile is-upload">
          <button type="button" className="dash-picture-tile-btn dash-focus" aria-disabled={busy || undefined} onClick={onUpload}>
            <ImagePlus aria-hidden="true" /><span>{t("Upload a picture")}</span>
          </button>
        </div>
        {pictures.map((picture, index) => {
          const src = pictureSrc(picture.url, pictureHost);
          return <div key={picture.id} role="listitem" className={cn("dash-picture-tile", picture.id === value && "is-on")}>
            <button type="button" className="dash-picture-tile-btn dash-focus" aria-label={t("Picture {number}", { number: index + 1 })} aria-pressed={picture.id === value}
              aria-disabled={busy || undefined} onClick={() => { if (!busy) onPick(picture); }}>
              {src ? <img src={src} alt="" loading="lazy" decoding="async" referrerPolicy="no-referrer" draggable={false} /> : <ImagePlus aria-hidden="true" />}
            </button>
            <button type="button" className="dash-picture-bin dash-focus" aria-label={t("Remove picture {number}", { number: index + 1 })} onClick={() => setAsking(picture)}>
              <Trash2 aria-hidden="true" />
            </button>
          </div>;
        })}
      </div>}
      {!asking && list?.loading ? <p className="dash-pick-note" role="status">{t("Loading…")}</p> : null}
      {!asking && list?.error && !list.loading ? <p className="dash-pick-note">{t("Couldn't load the pictures.")} <button type="button" className="dash-pick-retry dash-focus" onClick={list.retry}>{t("Try again")}</button></p> : null}
    </Popover.Content>
  </Popover.Portal>;
}
