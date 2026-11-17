import { useI18n as useMessageTranslation } from "@/i18n";
import { useId, useState } from "react";
import type { ReactNode } from "react";
import { labelProblem, VERSION_LABEL } from "@shared/version-label";
import type { Bot, Version } from "@/api";
import { errorText, useVersions } from "@/api/queries";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { commandText } from "@/lib/commands";
import { liveVersion, notPublished } from "@/lib/release-state";
import { cn } from "@/lib/utils";
import { useLabelVersion, usePending, useRelease, useRollback } from "../../bot/use-publish";
import { useConfirmFocus } from "./confirm-focus";
import { small } from "./problems";

import {T, useI18n} from "@/i18n";

/** A small label beside a version: Live, Not published. */
export function Tag({ live, children }: { live?: boolean; children: ReactNode }) {
  return <span className={cn("ml-2 rounded px-1.5 py-px text-[11px] font-bold uppercase", live ? "bg-success/18 text-[#57d38c]" : "bg-secondary text-foreground")}>{children}</span>;
}

/**
 * A version's label ("1.1"), edited in its row: Save, Remove (when it has one) or Cancel. The number stays the version's
 * own; the label only names it (src/shared/version-label.ts).
 */
function LabelForm({ bot, version, onDone }: { bot: Bot; version: Version; onDone: () => void }) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const [text, setText] = useState(version.label ?? "");
  const label = useLabelVersion(bot);
  const id = useId();
  const trimmed = text.trim();
  const problem = trimmed ? labelProblem(trimmed) : null;
  const save = (value: string | null) => label.mutate({ version: version.version, label: value }, { onSuccess: onDone });
  return (
    <form
      aria-label={translateMessage("Label version {value1}", { value1: version.version })}
      className="flex basis-full flex-wrap items-center justify-end gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        if (!problem) save(trimmed || null);
      }}
    >
      <Input
        autoFocus
        aria-label={t("Label")}
        aria-describedby={id}
        aria-invalid={!!problem || label.isError}
        maxLength={VERSION_LABEL.max}
        placeholder={t("1.1")}
        value={text}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onDone();
        }}
        className="h-7 w-28 font-mono text-[13px]"
      />
      <Button type="submit" variant="blurple" className={small} disabled={label.isPending || !!problem || trimmed === (version.label ?? "")}>
         <T source={"Save"} /></Button>
      {version.label ? (
        <Button type="button" variant="grey" className={small} disabled={label.isPending} onClick={() => save(null)}>
           <T source={"Remove"} /></Button>
      ) : null}
      <Button type="button" variant="text-link" className={small} onClick={onDone}>
         <T source={"Cancel"} /></Button>
      <span id={id} role={problem || label.isError ? "alert" : undefined} className={cn("basis-full text-right text-[13px]", problem || label.isError ? "text-dc-red-text" : "text-muted-foreground")}>
        {problem ?? (label.isError ? errorText(label.error) : translateMessage("A name shown beside its number, like 1.1 or 2.0."))}
      </span>
    </form>
  );
}

/**
 * Its versions, newest first (the tab shows from the second one). Once it's published, a version newer than the live
 * one can be published, and an older one (with its code kept) rolled back to, after a confirm in its row.
 */
export function VersionsPanel({ bot }: { bot: Bot }) {
  const { t: translateMessage } = useMessageTranslation();
  const { date } = useI18n();
  const { t } = useI18n();
  const versions = useVersions(bot.id);
  const release = useRelease(bot);
  const rollback = useRollback(bot);
  const pending = usePending(bot) > 0;
  const [confirming, setConfirming] = useState<number | null>(null);
  const [labeling, setLabeling] = useState<number | null>(null);
  const focus = useConfirmFocus();
  const question = useId();
  if (versions.isPending) return <Skeleton className="h-40 rounded-xl" />;
  const list = versions.data ?? [];
  // The bot's record and its versions are separate reads: the newer says what's live (lib/release-state.ts).
  const live = liveVersion(bot, list);
  if (!list.length)
    return (
      <p className="rounded-xl border border-dashed border-input p-8 text-center text-sm text-muted-foreground">
         <T source={"No versions yet. Each time you publish, a version is saved here, so you can always go back."} /></p>
    );
  const action = (version: Version) => {
    // Banned: no version can be published or rolled back to until the camelBots team lifts the ban.
    if (bot.banned || live === null || version.version === live) return null;
    if (notPublished(version, live))
      return (
        <Button variant="blurple" className={small} disabled={release.isPending} onClick={() => release.mutate({ version: version.version })}>
           <T source={"Publish"} /></Button>
      );
    if (!version.hasSources) return null;
    if (confirming === version.version)
      return (
        <span role="group" aria-label={translateMessage("Roll back to version {value1}?", { value1: version.version })} className="flex basis-full flex-wrap items-center justify-end gap-2">
          <span id={question} className="text-[13px] text-muted-foreground">
             <T source={"Discord switches to version"} /> {version.version}<T source={"'s code now, as a new version. Saved data stays."} />{pending ? translateMessage(" Your unpublished changes are replaced.") : ""}
          </span>
          <Button
            variant="blurple"
            className={small}
            disabled={rollback.isPending}
            onClick={() => {
              focus.return();
              setConfirming(null);
              rollback.mutate(version.version);
            }}
          >
             <T source={"Roll back"} /></Button>
          <Button
            ref={focus.safe}
            variant="text-link"
            className={small}
            aria-describedby={question}
            onClick={() => {
              focus.return();
              setConfirming(null);
            }}
          >
             <T source={"Cancel"} /></Button>
        </span>
      );
    return (
      <Button ref={focus.asker} variant="grey" className={small} onClick={() => setConfirming(version.version)}>
         <T source={"Roll back"} /></Button>
    );
  };
  return (
    <ol aria-label={t("Versions")} className="rounded-xl border bg-card">
      {list.map((version) => {
        const isLive = version.version === live;
        const newer = notPublished(version, live);
        // The live version's commands share the app with its Discord Activity entry point, which camel keeps.
        const kept = isLive && bot.app?.entryPoint ? [t("Discord Activity entry point (kept)")] : [];
        const commands = [...version.manifest.commands.map((command) => commandText(bot, command)), ...kept].join(", ");
        return (
          <li key={version.version} className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 border-t px-3.5 py-2.5 text-sm first:border-t-0", isLive && "bg-success/[0.06]")}>
            <div className="grid min-w-0 flex-1 gap-0.5">
              <div>
                <b className="font-semibold text-dc-strong"><T source={"Version"} /> {version.version}</b>
                {version.label ? <span className="ml-2 rounded bg-secondary px-1.5 py-px font-mono text-[12px] text-dc-strong">{version.label}</span> : null}
                {isLive ? <Tag live><T source={"Live"} /></Tag> : null}
                {newer ? <Tag><T source={"Not published"} /></Tag> : null}
                {labeling !== version.version ? (
                  <Button variant="text-link" className={cn(small, "ml-1")} onClick={() => setLabeling(version.version)}>
                    {version.label ? translateMessage("Edit label") : translateMessage("Add label")}
                  </Button>
                ) : null}
              </div>
              <span className="text-[13px] text-muted-foreground">
                {commands || translateMessage("No commands")} · {date(version.createdAt, { month: "short", day: "numeric" })}
                {version.rolledBackFrom !== null ? translateMessage(" · from version {value1}'s code", { value1: version.rolledBackFrom }) : ""}
              </span>
            </div>
            {action(version)}
            {labeling === version.version ? <LabelForm bot={bot} version={version} onDone={() => setLabeling(null)} /> : null}
          </li>
        );
      })}
    </ol>
  );
}
