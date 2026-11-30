import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Check, CircleHelp, Loader2, Pencil, Sparkles, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { newNameRefusal } from "@shared/known-names";
import { isEnglishLocale, MULTILINGUAL_TEMPLATE_SLUGS, TEMPLATE_STARTS, templateStartNeedsBuilder } from "@shared/template-starts";
import { api, ApiError, type AppPatch, type Bot, type DiscordApp, type Me, type StartTemplate } from "@/api";
import { errorText, keys, storeApp, useApps, useBots } from "@/api/queries";
import { BotPicture } from "@/components/discord/bot-picture";
import { CamelMark } from "@/components/discord/camel-mark";
import { Checkbox } from "@/components/discord/controls";
import { PlanBadge, useOwnAppPlanLine } from "@/components/discord/own-app-plan";
import { PicturePicker } from "@/components/discord/picture-picker";
import { useGetHelp } from "@/components/discord/use-get-help";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { keyboardOnly, Tip, Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { localeNames, T, useI18n } from "@/i18n";
import { LanguagePicker } from "@/i18n/language-picker";
import {
  appName,
  appNameProblem,
  isKnownName,
  nameFix,
  nameProblem,
  pictureColor,
  readsMessages,
  usedPictures as usedPicturesOf,
  type AppChoice,
  type AppPicture,
} from "@/lib/create-flow";
import { emojiPicture } from "@/lib/image";
import { sessionStore } from "@/lib/kickoff";
import { ownLookChanges } from "@/lib/look";
import { openOwnAppPaywall, ownAppLimit } from "@/lib/own-app-room";
import { shortDescription, slugName } from "@/lib/naming";
import { pickedMessage, startTemplate, templateBot, templateKickoffMessage } from "@/lib/template-starts";
import { cn } from "@/lib/utils";
import { startInChat } from "../chat/chat-store";
import { ConnectStep, type FoundApp } from "./connect-step";
import { FieldLabel, StepHead } from "./step-head";

const GREY = "#4f545c";

/** Draw an emoji avatar PNG when canvas is available; returns undefined in headless environments without 2D canvas. */
function safeEmojiPicture(emoji: string, color: string): string | undefined {
  try {
    return emojiPicture(emoji, color);
  } catch {
    return undefined;
  }
}

/**
 * Hybrid 1-Screen Quick-Start (`/new?start=<id>`):
 * - Lightweight, calm, Discord-native single screen that fits above the fold on both desktop and 375px phones.
 * - Uses progressive disclosure: clicking the avatar or "Edit" expands the full picture picker & Look toggle;
 *   selecting "Your own app" expands the inline Discord app connector (BYOB).
 * - If the start already has an unpublished bot (`botId` present, including 24h idempotent reopens), reopens it in chat.
 * - On submit, deterministically copies the template at $0 AI cost and auto-saves `bot_profiles` ("Look in Discord").
 * - Case 1 (blank customization AND (English OR multilingual `voice`)): opens chat directly on the primary "Add to Discord" card.
 * - Case 2 (typed customization OR non-English locale on a non-`voice` slug): kicks off camel-builder with the `<template-start>` lead block.
 * - With no room on their plan for another own app (lib/own-app-room.ts), "Your own app" shows the plan it comes with,
 *   and choosing it opens the paywall instead of the connector.
 */
export function StartFromTemplate({ start, me }: { start: string; me?: Me }) {
  const { t, locale } = useI18n();
  const client = useQueryClient();
  const navigate = useNavigate();
  const bots = useBots();
  const startQuery = useQuery({
    queryKey: ["template-start", start],
    queryFn: () => api.templateStart(start),
    retry: false,
  });

  // Idempotent reopen: if this start already made a bot, open it directly in chat instead of creating a duplicate.
  const [reopenFailed, setReopenFailed] = useState<string | null>(null);
  const reopened = useRef<string | null>(null);
  const existingBotId = startQuery.data?.botId ?? null;
  useEffect(() => {
    if (!existingBotId || reopened.current === existingBotId) return;
    reopened.current = existingBotId;
    const listed = bots.data?.find((candidate) => candidate.id === existingBotId);
    (listed ? Promise.resolve(listed) : api.bot(existingBotId))
      .then(async (bot) => {
        client.setQueryData(keys.bot(bot.id), bot);
        startInChat({ id: bot.id, name: bot.name });
        await client.invalidateQueries({ queryKey: ["builder"], exact: true });
        await navigate({ to: "/", replace: true });
        client.setQueryData<Bot[]>(keys.bots, (list) => list && [bot, ...list.filter((other) => other.id !== bot.id)]);
        void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      })
      .catch((error) => setReopenFailed(errorText(error)));
  }, [existingBotId, bots.data, client, navigate]);

  const botsReady = !!bots.data || bots.errorUpdateCount > 0;
  const entry = startQuery.data ? TEMPLATE_STARTS[startQuery.data.slug] : undefined;

  if (reopenFailed || startQuery.isError || (startQuery.isSuccess && !entry)) {
    const message = reopenFailed ?? (startQuery.error ? errorText(startQuery.error) : t("This start expired. Open its link again."));
    return (
      <main className="grid min-h-dvh place-items-center p-6 text-center">
        <div className="max-w-sm">
          <h1 className="text-lg font-semibold text-dc-strong"><T source={"We couldn't start your bot"} /></h1>
          <p role="alert" className="mt-2 text-sm text-muted-foreground">{message}</p>
          <Button asChild className="mt-4" variant="blurple" size="sm">
            <Link to="/new" search={{}}><T source={"Make a bot"} /></Link>
          </Button>
        </div>
      </main>
    );
  }

  if (existingBotId) {
    return (
      <main className="grid min-h-dvh place-items-center p-6" aria-busy="true">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <T source={"Opening your bot…"} />
        </p>
      </main>
    );
  }

  if (!startQuery.data || !entry || !botsReady) {
    return (
      <main className="grid min-h-dvh place-items-center p-6" aria-busy="true">
        <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <Loader2 className="size-4 animate-spin" />
          <T source={"Loading your bot…"} />
        </p>
      </main>
    );
  }

  return (
    <QuickStartForm
      startId={start}
      slug={startQuery.data.slug}
      picks={startQuery.data.picks}
      bots={bots.data ?? []}
      locale={locale}
      me={me}
    />
  );
}

function QuickStartForm({
  startId,
  slug,
  picks,
  bots,
  locale,
  me,
}: {
  startId: string;
  slug: string;
  picks: readonly string[];
  bots: readonly Bot[];
  locale: ReturnType<typeof useI18n>["locale"];
  me?: Me;
}) {
  const { t } = useI18n();
  const planLine = useOwnAppPlanLine();
  const client = useQueryClient();
  const navigate = useNavigate();
  const entry = TEMPLATE_STARTS[slug]!;
  const problemId = useId();
  const customId = useId();
  const nameId = useId();

  const yourNames = useMemo(() => bots.map((bot) => bot.name), [bots]);
  const usedPictures = useMemo(() => usedPicturesOf(bots), [bots]);
  const suggested = useMemo(() => templateBot(entry, bots), [entry, bots]);

  const [nameInput, setNameInput] = useState<string | undefined>(undefined);
  const [emojiChoice, setEmojiChoice] = useState<{ emoji: string; color: string } | undefined>(undefined);
  const [picture, setPicture] = useState<string | undefined>(undefined);
  const [look, setLook] = useState(true);
  const [editingLook, setEditingLook] = useState(false);
  const [appChoice, setAppChoice] = useState<AppChoice>("camel");
  const [customization, setCustomization] = useState<string>(() => (picks.length ? pickedMessage(slug, picks, t) : ""));

  // Your own app (BYOB) state — matches CreateFlow's ConnectStep + OwnNameStep pattern.
  const apps = useApps(appChoice === "own");
  const appsOff = apps.error instanceof ApiError && apps.error.code === "apps_unavailable";
  const [connected, setConnected] = useState<DiscordApp | null>(null);
  const [appId, setAppId] = useState<string | undefined>(undefined);
  const [appBefore, setAppBefore] = useState(false);
  const [codeGrant, setCodeGrant] = useState(false);
  const [appNameInput, setAppNameInput] = useState<string | undefined>(undefined);
  const [appPicture, setAppPicture] = useState<AppPicture | null | undefined>(undefined);

  const appConnected = appId ? (apps.data?.find((candidate) => candidate.id === appId) ?? (connected?.id === appId ? connected : undefined)) : undefined;
  const ownApp = appChoice === "own" ? appConnected : undefined;
  // No room on their plan for another own app (and none of theirs free to use): that choice opens the paywall.
  const ownLimit = ownAppLimit(me, apps.data, { reuse: true });
  const noOwnRoom = !!ownLimit;
  useEffect(() => {
    if (noOwnRoom && appChoice === "own" && !appId) setAppChoice("camel");
  }, [noOwnRoom, appChoice, appId]);
  const found: FoundApp | null = appConnected ? { app: appConnected, before: appBefore, codeGrant } : null;

  const name = nameInput ?? suggested.name;
  const emoji = emojiChoice?.emoji ?? suggested.avatarEmoji ?? entry.emoji ?? "🤖";
  const color = emojiChoice?.color ?? suggested.avatarColor ?? pictureColor(emoji) ?? GREY;
  const command = (isKnownName(name) ? "" : slugName(name)) || suggested.name;

  const discordName = appConnected?.name ?? appName(command);
  const ownName = appNameInput ?? discordName;
  const presetUri = useMemo(
    () => (appConnected && !appConnected.avatarUrl && appPicture === undefined ? safeEmojiPicture(emoji, color) : undefined),
    [appConnected, appPicture, emoji, color],
  );
  const resolvedOwnPicture: AppPicture | undefined =
    appPicture === null ? undefined : (appPicture ?? (presetUri ? { emoji, color, uri: presetUri } : undefined));
  const ownColor = resolvedOwnPicture?.emoji ? (resolvedOwnPicture.color ?? pictureColor(resolvedOwnPicture.emoji) ?? GREY) : color;

  const [refused, setRefused] = useState<{ name: string; text: string } | null>(null);
  const activeRefused = refused?.name === name ? refused : null;
  const problem = nameProblem(name, yourNames) ?? activeRefused?.text ?? null;
  const fix = problem ? nameFix(name, activeRefused ? [...yourNames, name] : yourNames, suggested.name) : null;
  const ownProblem = ownApp ? appNameProblem(ownName, ownApp.name) : null;
  const ownRefused = !!ownApp && !!newNameRefusal(ownName, ownApp.name);

  const needsBuilder = templateStartNeedsBuilder(slug, { customization, locale });
  const autoTranslate = !isEnglishLocale(locale) && !MULTILINGUAL_TEMPLATE_SLUGS.has(slug);
  const shownName = ownApp
    ? (ownRefused ? t("your bot") : ownName.trim() || ownApp.name)
    : ((isKnownName(name) ? "" : name) || t("your bot"));
  const previewHandle = ownApp ? (ownName.trim() || ownApp.name) : (slugName(name) || suggested.name);
  const previewPicture = ownApp ? (resolvedOwnPicture?.uri ?? ownApp.avatarUrl ?? undefined) : picture;
  const previewEmoji = ownApp ? (resolvedOwnPicture?.emoji ?? emoji) : emoji;
  const previewColor = ownApp ? ownColor : color;

  const create = useMutation({
    mutationFn: async () => {
      const trimmedCustom = customization.trim();
      const picked = pickedMessage(slug, picks, t);
      const description = shortDescription(t(entry.seed));
      const kickoffText = templateKickoffMessage(slug, {
        customization: trimmedCustom,
        locale,
        languageName: localeNames[locale],
        t,
      });

      let payload: StartTemplate;
      if (ownApp) {
        const changes = ownLookChanges(ownApp, { name: ownName, avatar: resolvedOwnPicture?.uri });
        if (Object.keys(changes.user).length) {
          const pushed = await api.updateApp(ownApp.id, changes.user as AppPatch);
          storeApp(client, pushed);
          if (connected?.id === pushed.id) setConnected(pushed);
          setAppNameInput(undefined);
          setAppPicture(undefined);
        }
        payload = {
          appId: ownApp.id,
          description,
          avatarEmoji: resolvedOwnPicture?.emoji ?? emoji,
          avatarColor: ownColor,
          ...(picked ? { pickedMessage: picked } : {}),
          ...(trimmedCustom ? { customization: trimmedCustom } : {}),
          locale,
        };
      } else {
        const lookAvatar = look && !picture ? safeEmojiPicture(emoji, color) : undefined;
        payload = {
          name,
          description,
          avatarEmoji: emoji,
          avatarColor: color,
          ...(picture ? { picture } : {}),
          look,
          ...(lookAvatar ? { lookAvatar } : {}),
          ...(picked ? { pickedMessage: picked } : {}),
          ...(trimmedCustom ? { customization: trimmedCustom } : {}),
          locale,
        };
      }

      return startTemplate(api, startId, bots, sessionStore(), undefined, {
        start: { slug, picks },
        input: payload,
        kickoff: kickoffText,
        fallbackSeed: t(entry.seed),
      });
    },
    onMutate: () => setRefused(null),
    onSuccess: async ({ bot }) => {
      client.setQueryData(keys.bot(bot.id), bot);
      startInChat({ id: bot.id, name: bot.name });
      await client.invalidateQueries({ queryKey: ["builder"], exact: true });
      await navigate({ to: "/", replace: true });
      client.setQueryData<Bot[]>(keys.bots, (list) => list && [bot, ...list.filter((other) => other.id !== bot.id)]);
      void client.invalidateQueries({ queryKey: keys.bots, exact: true });
      if (bot.app) void client.invalidateQueries({ queryKey: keys.apps });
    },
    onError: (error) => {
      if (!ownApp && error instanceof ApiError && error.status === 409) {
        setNameInput(name);
        void client.invalidateQueries({ queryKey: keys.bots, exact: true });
        setRefused({
          name,
          text: error.code === "name_taken" ? t("You already have a bot called {value1}.", { value1: name }) : errorText(error),
        });
        return;
      }
      toast.error(errorText(error));
    },
  });

  const canSubmit = !create.isPending && (appChoice === "camel" ? !problem : !!ownApp && !ownProblem);
  const brandNew = bots.length === 0;
  const clearOwnApp = () => {
    setAppId(undefined);
    setAppBefore(false);
    setCodeGrant(false);
    setAppNameInput(undefined);
    setAppPicture(undefined);
  };

  return (
    <main data-quick-start={slug} className="flex h-dvh min-w-0 flex-col bg-background">
      <header className="grid h-14 flex-none grid-cols-[1fr_auto] items-center gap-3 pr-3 pl-4 max-md:h-12 max-md:pr-2">
        <div className="flex min-w-0 items-center gap-2">
          {brandNew ? (
            <>
              <CamelMark className="size-7 text-white" />
              <span className="sr-only"><T source={"Camel"} /></span>
            </>
          ) : null}
        </div>
        <div className="flex min-w-0 items-center justify-end gap-2">
          <LanguagePicker compact />
          <QuickStartHelp className={brandNew ? undefined : "md:hidden"} />
          {brandNew ? null : (
            <Tip text={t("Close")} side="bottom" describe={false}>
              <Button asChild variant="ghost" size="icon-sm" className="text-muted-foreground hover:text-foreground">
                <Link to="/" aria-label={t("Close")}>
                  <X className="size-5" />
                </Link>
              </Button>
            </Tip>
          )}
        </div>
      </header>

      <div className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto [&_:focus-visible]:scroll-mb-24 max-md:[&_:focus-visible]:scroll-mb-20">
        <div className="mx-auto grid w-full min-w-0 max-w-[560px] flex-none grid-cols-1 animate-in content-start gap-4 px-6 pt-[clamp(16px,5vh,56px)] pb-3 duration-300 fade-in slide-in-from-bottom-[6px] max-md:gap-3.5 max-md:px-4 max-md:pt-2 max-md:pb-6">
          {/* Calm hero: exact template title + concise description */}
          <StepHead title={t(entry.title, { name: previewHandle })} focus>
            {t(entry.body, { name: previewHandle })}
          </StepHead>

          {/* 1. Compact Discord-native Identity Card (progressive disclosure for picture picker & Look details) */}
          <section className="grid min-w-0 grid-cols-1 rounded-xl border border-dc-window-border bg-dc-window p-4 max-md:p-3.5">
            {appChoice === "camel" ? (
              <>
                <div className="flex items-start gap-3.5">
                  <button
                    type="button"
                    aria-expanded={editingLook}
                    aria-label={t("Picture for {value1}", { value1: slugName(name) || t("your bot") })}
                    onClick={() => setEditingLook((open) => !open)}
                    translate="no"
                    className="group relative mt-1 flex-none rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <BotPicture picture={previewPicture} emoji={previewEmoji} color={previewColor} className="size-14 text-[56px] transition-opacity group-hover:opacity-90" />
                    <span
                      aria-hidden
                      className="absolute -right-0.5 -bottom-0.5 grid size-5 place-items-center rounded-full bg-card text-dc-strong ring-2 ring-dc-window transition-colors group-hover:bg-brand group-hover:text-white"
                    >
                      <Pencil className="size-2.5" />
                    </span>
                  </button>
                  <div className="grid min-w-0 flex-1 gap-1">
                    <label htmlFor={nameId} className="grid gap-1">
                      <FieldLabel><T source={"Name"} /></FieldLabel>
                      <Input
                        id={nameId}
                        value={name}
                        maxLength={40}
                        spellCheck={false}
                        autoComplete="off"
                        autoCapitalize="none"
                        aria-invalid={!!problem}
                        aria-describedby={problem ? problemId : undefined}
                        onChange={(event) => {
                          const input = event.target;
                          const typed = input.value.toLowerCase().replace(/\s/g, "-");
                          if (typed !== input.value) {
                            const { selectionStart, selectionEnd } = input;
                            input.value = typed;
                            input.setSelectionRange(selectionStart, selectionEnd);
                          }
                          setNameInput(typed);
                        }}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
                          event.preventDefault();
                          if (canSubmit) create.mutate();
                        }}
                        className="h-10 rounded-lg border-input bg-[#0b0b0d] px-2.5 text-base text-foreground shadow-none focus-visible:border-brand md:text-base dark:bg-[#0b0b0d] aria-invalid:focus-visible:border-dc-red-text"
                      />
                    </label>
                    {problem ? (
                      <p id={problemId} className="text-[13px] text-dc-red-text">
                        {problem}
                        {fix ? (
                          <>
                            {" "}
                            <button type="button" onClick={() => setNameInput(fix)} className="text-dc-link hover:underline" translate="no">
                              <T source={"Use “"} />{fix}”
                            </button>
                          </>
                        ) : null}
                      </p>
                    ) : null}
                  </div>
                </div>

                {/* Quiet Discord Look summary strip + clear Picture toggle */}
                <div className="mt-3 flex items-center justify-between gap-3 border-t border-border/60 pt-2.5 text-[13px]">
                  <span className="min-w-0 leading-snug text-muted-foreground">
                    {look
                      ? t("In its servers, camelBot replies as {name}, with its picture.", { name: slugName(name) || t("your bot") })
                      : <><T source={"Your picture shows in Camel. In Discord,"} /> {slugName(name) || t("your bot")}<T source={"'s replies come from camelBot."} /></>}
                  </span>
                  <button
                    type="button"
                    aria-expanded={editingLook}
                    onClick={() => setEditingLook((open) => !open)}
                    translate="no"
                    className="shrink-0 rounded-sm font-medium text-dc-link hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    {editingLook ? t("Done") : t("Change picture")}
                  </button>
                </div>

                {/* Progressively disclosed picture picker & Look checkbox */}
                {editingLook ? (
                  <div className="mt-3 grid gap-3.5 border-t border-border/60 pt-3.5">
                    <div className="grid gap-1.5" translate="no">
                      <FieldLabel><T source={"Picture"} /></FieldLabel>
                      <PicturePicker
                        label={t("Picture for {value1}", { value1: slugName(name) || t("your bot") })}
                        value={picture ? null : { emoji, color }}
                        onEmoji={(chosen) => {
                          setEmojiChoice(chosen);
                          setPicture(undefined);
                        }}
                        upload={picture}
                        onUpload={setPicture}
                        used={usedPictures}
                      />
                    </div>
                    <Checkbox
                      className="rounded-lg border border-input bg-background/40 px-3 py-2 text-sm"
                      checked={look}
                      onCheckedChange={setLook}
                      label={<span className="font-medium text-dc-strong"><T source={"Use this name and picture in Discord"} /></span>}
                    />
                  </div>
                ) : null}
              </>
            ) : ownApp ? (
              <>
                <div className="flex items-start gap-3.5">
                  <button
                    type="button"
                    aria-expanded={editingLook}
                    aria-label={t("Picture for {value1}", { value1: ownName.trim() || ownApp.name })}
                    onClick={() => setEditingLook((open) => !open)}
                    translate="no"
                    className="group relative mt-1 flex-none rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                  >
                    <BotPicture picture={previewPicture} emoji={previewEmoji} color={previewColor} className="size-14 text-[56px] transition-opacity group-hover:opacity-90" />
                    <span
                      aria-hidden
                      className="absolute -right-0.5 -bottom-0.5 grid size-5 place-items-center rounded-full bg-card text-dc-strong ring-2 ring-dc-window transition-colors group-hover:bg-brand group-hover:text-white"
                    >
                      <Pencil className="size-2.5" />
                    </span>
                  </button>
                  <div className="grid min-w-0 flex-1 gap-1">
                    <label htmlFor={nameId} className="grid gap-1">
                      <FieldLabel><T source={"Name"} /></FieldLabel>
                      <Input
                        id={nameId}
                        value={ownName}
                        maxLength={40}
                        autoComplete="off"
                        aria-invalid={!!ownProblem}
                        aria-describedby={ownProblem ? problemId : undefined}
                        onChange={(event) => setAppNameInput(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
                          event.preventDefault();
                          if (canSubmit) create.mutate();
                        }}
                        className="h-10 rounded-lg border-input bg-[#0b0b0d] px-2.5 text-base text-foreground shadow-none focus-visible:border-brand md:text-base dark:bg-[#0b0b0d] aria-invalid:focus-visible:border-dc-red-text"
                      />
                    </label>
                    {ownProblem ? <p id={problemId} className="text-[13px] text-dc-red-text">{ownProblem}</p> : null}
                  </div>
                </div>
                {editingLook ? (
                  <div className="mt-3 grid gap-1.5 border-t border-border/60 pt-3.5" translate="no">
                    <FieldLabel><T source={"Picture"} /></FieldLabel>
                    <PicturePicker
                      label={t("Picture for {value1}", { value1: ownName.trim() || ownApp.name })}
                      value={resolvedOwnPicture?.emoji ? { emoji: resolvedOwnPicture.emoji, color: resolvedOwnPicture.color ?? pictureColor(resolvedOwnPicture.emoji) ?? GREY } : null}
                      onEmoji={(chosen) => {
                        const uri = safeEmojiPicture(chosen.emoji, chosen.color);
                        setAppPicture(uri ? { ...chosen, uri } : null);
                      }}
                      upload={resolvedOwnPicture && !resolvedOwnPicture.emoji ? resolvedOwnPicture.uri : null}
                      onUpload={(uri) => setAppPicture({ uri })}
                      current={ownApp.avatarUrl}
                      onCurrent={() => setAppPicture(undefined)}
                      used={usedPictures}
                    />
                  </div>
                ) : null}
              </>
            ) : (
              <p className="text-sm text-muted-foreground">
                <T source={"Connect your app below before creating."} />
              </p>
            )}
          </section>

          {/* 2. Responsive Discord App selector (stacks cleanly on phones; BYOB ConnectStep disclosed only on selection) */}
          <section className="grid min-w-0 grid-cols-1 gap-2">
            <FieldLabel><T source={"Discord app"} /></FieldLabel>
            <div role="radiogroup" aria-label={t("Your bot's Discord app")} className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
              <label
                className={cn(
                  "flex min-w-0 cursor-pointer items-start gap-2.5 rounded-xl border border-input bg-card px-3 py-2.5 transition-[border-color,box-shadow,background-color] duration-150 hover:border-[#4a4b53] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
                  appChoice === "camel" && "border-brand bg-[color-mix(in_srgb,var(--brand)_8%,var(--card))] shadow-[0_0_0_1px_var(--brand)] hover:border-brand",
                )}
              >
                <input
                  type="radio"
                  name="quick-start-app"
                  value="camel"
                  className="dc-radio mt-0.5 focus-visible:outline-none"
                  checked={appChoice === "camel"}
                  onChange={() => setAppChoice("camel")}
                />
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5 text-[14px] text-dc-strong">
                    <strong className="font-semibold"><T source={"Camel's app"} /></strong>
                    <span className="rounded-full bg-success/18 px-1.5 py-px text-[10.5px] font-bold whitespace-nowrap text-dc-green-text" translate="no">
                      <T source={"Recommended"} />
                    </span>
                  </span>
                  <span className="text-[12.5px] leading-snug text-muted-foreground">
                    {ownLimit ? t("Free and ready now.") : t("Ready now. Nothing to set up.")}
                  </span>
                </span>
              </label>

              <label
                className={cn(
                  "flex min-w-0 cursor-pointer items-start gap-2.5 rounded-xl border border-input bg-card px-3 py-2.5 transition-[border-color,box-shadow,background-color] duration-150 hover:border-[#4a4b53] has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-ring",
                  appChoice === "own" && "border-brand bg-[color-mix(in_srgb,var(--brand)_8%,var(--card))] shadow-[0_0_0_1px_var(--brand)] hover:border-brand",
                )}
              >
                <input
                  type="radio"
                  name="quick-start-app"
                  value="own"
                  className="dc-radio mt-0.5 focus-visible:outline-none"
                  checked={appChoice === "own"}
                  onChange={() => (ownLimit ? openOwnAppPaywall(ownLimit, "quick_start") : setAppChoice("own"))}
                />
                <span className="grid min-w-0 flex-1 gap-0.5">
                  <span className="flex flex-wrap items-center gap-1.5 text-[14px] text-dc-strong">
                    <strong className="font-semibold"><T source={"Your own app"} /></strong>
                    {ownLimit?.upgradeTier ? <PlanBadge tier={ownLimit.upgradeTier} className="px-1.5 text-[10.5px]" /> : null}
                  </span>
                  {ownLimit ? (
                    <span className="text-[12.5px] leading-snug text-muted-foreground">{planLine(ownLimit)}</span>
                  ) : appConnected ? (
                    <span className="flex items-center gap-1 text-[12.5px] font-medium text-dc-green-text" translate="no">
                      <Check aria-hidden className="size-3.5 shrink-0" />
                      <span className="truncate">{t("Connected: {name}", { name: appConnected.name })}</span>
                    </span>
                  ) : (
                    <span className="text-[12.5px] leading-snug text-muted-foreground"><T source={"Its own Discord account, profile, and /commands."} /></span>
                  )}
                </span>
              </label>
            </div>

            {appChoice === "own" ? (
              <div className="grid min-w-0 grid-cols-1 gap-3 rounded-xl border border-dc-window-border bg-dc-window p-4 max-md:p-3.5">
                <ConnectStep
                  appName={appName(command)}
                  found={found}
                  apps={apps.data}
                  appsOff={appsOff}
                  reads={readsMessages(entry.seed)}
                  onFound={(next) => {
                    setConnected(next.app);
                    setAppId(next.app.id);
                    setAppBefore(next.before);
                    setCodeGrant(next.codeGrant);
                    setAppNameInput(undefined);
                    setAppPicture(undefined);
                  }}
                  onClear={clearOwnApp}
                  onCamel={() => setAppChoice("camel")}
                />
              </div>
            ) : null}
          </section>

          {/* 3. Lightweight optional customization box (blank by default) */}
          <section className="grid min-w-0 grid-cols-1 gap-1.5">
            <label htmlFor={customId} className="flex items-baseline gap-2">
              <FieldLabel><T source={"Anything to customize?"} /></FieldLabel>
              <span className="text-xs text-muted-foreground"><T source={"Optional"} /></span>
            </label>
            <textarea
              id={customId}
              rows={2}
              maxLength={4000}
              value={customization}
              placeholder={t("Leave blank to use it right away, or tell us what to change.")}
              onChange={(event) => setCustomization(event.target.value)}
              className="min-h-[60px] w-full min-w-0 resize-y rounded-lg border border-input bg-[#0b0b0d] px-3 py-2 text-[15px] text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-brand"
            />
            {autoTranslate ? (
              <p className="flex items-start gap-1.5 text-[13px] leading-snug text-muted-foreground">
                <Sparkles aria-hidden className="mt-0.5 size-3.5 shrink-0 text-dc-blurple-text" />
                <span className="min-w-0">{t("We'll translate your bot's Discord commands and messages into {language} automatically.", { language: localeNames[locale] })}</span>
              </p>
            ) : null}
          </section>
        </div>

        {/* Inline primary CTA directly under form on desktop; sticky bottom bar on phones */}
        <footer className="flex-none md:pb-8 max-md:sticky max-md:bottom-0 max-md:z-10 max-md:mt-auto max-md:border-t max-md:border-border/60 max-md:bg-background/95 max-md:backdrop-blur-xs">
          <div className="mx-auto flex w-full max-w-[560px] items-center justify-end gap-3 px-6 py-2 max-md:px-4 max-md:py-2.5">
            <Button
              variant="blurple"
              className="h-10 w-full px-5 text-[15px] font-semibold"
              disabled={!canSubmit}
              translate="no"
              onClick={() => create.mutate()}
            >
              {create.isPending ? (
                <>
                  <Loader2 aria-hidden className="size-4 animate-spin" />
                  <span className="truncate">{t("Creating {name}…", { name: shownName })}</span>
                </>
              ) : (
                <span className="truncate">
                  {needsBuilder ? t("Create {name}", { name: shownName }) : t("Create & Add to Discord")}
                </span>
              )}
            </Button>
          </div>
        </footer>
      </div>
    </main>
  );
}

function QuickStartHelp({ className }: { className?: string }) {
  const { t } = useI18n();
  const help = useGetHelp(null);
  return (
    <>
      <Tooltip disableHoverableContent>
        <TooltipTrigger asChild onFocus={keyboardOnly}>
          <Button {...help.trigger} variant="ghost" size="icon-sm" aria-label={t("Get help")} className={cn("text-muted-foreground hover:text-foreground", className)}>
            <CircleHelp aria-hidden className="size-5" />
          </Button>
        </TooltipTrigger>
        <TooltipContent side="bottom"><T source={"Get help"} /></TooltipContent>
      </Tooltip>
      {help.dialog}
    </>
  );
}
