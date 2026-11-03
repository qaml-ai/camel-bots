import { useI18n as useMessageTranslation } from "@/i18n";
import { AtSign, Hash } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { CamelBotProfile, Me } from "@/api";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { AppChoice, KindInfo } from "@/lib/create-flow";
import { advance, FADE_MS, playScene, progress, sceneLengths, SCENES, startTour, TICK_MS, type SceneId } from "@/lib/scene-tour";
import { cn } from "@/lib/utils";
import { appAuthor, SCENE_VIEWS, type Look } from "./scenes";

import { useI18n } from "@/i18n";
const reducedMotion = () => typeof window !== "undefined" && window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * One Discord window showing the picked option, scene by scene (docs/discord-ui.md). Line tabs above it jump to a scene
 * (also with the arrow keys); the active tab's underline is the progress. It plays the four scenes once, then rests on
 * Commands; a clicked tab plays its scene once. During the tour, hovering or focusing it holds on the current scene.
 * Reduced motion: no autoplay, each tab shows its scene's last frame. Picking the other card switches the window to it,
 * keeping the scene. `camelLook`: the bot's look on Camel's app; `camel`: camelBot, Camel's app's own Discord user.
 */
export function SceneCarousel({ app, name, appName, look, camelLook, camel, kind, me }: {
  app: AppChoice;
  name: string;
  appName: string;
  look: Look;
  camelLook: Look;
  camel: CamelBotProfile;
  kind: KindInfo;
  me: Me;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const [reduce] = useState(reducedMotion);
  const [tour, setTour] = useState(() => startTour(reduce));
  // During the tour, pointing at it or focusing it holds on the current scene; each lets go on its own.
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const hold = hover || focus;
  const lens = useMemo(() => sceneLengths({ name, appName, command: kind.command.name }), [name, appName, kind]);
  const live = useRef({ lens, hold });
  live.current = { lens, hold };
  const resting = tour.mode === "rest";
  useEffect(() => {
    if (resting) return;
    const timer = window.setInterval(() => setTour((current) => advance(current, TICK_MS, live.current.lens, live.current.hold)), TICK_MS);
    return () => window.clearInterval(timer);
  }, [resting]);

  const scene = SCENES[tour.index];
  const own = app === "own";
  const View = SCENE_VIEWS[scene.id];
  const leaving = tour.mode === "tour" && tour.t > lens[tour.index];
  const pick = (id: string) => setTour(playScene(SCENES.findIndex((candidate) => candidate.id === id), reduce));
  return (
    <Tabs
      value={scene.id}
      onValueChange={pick}
      className="gap-2.5"
      data-mode={tour.mode}
      // Holds once the pointer moves over it (not when it just appears under a resting pointer), and on keyboard focus.
      onMouseMove={() => !hover && tour.mode === "tour" && setHover(true)}
      onMouseLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocus(false);
      }}
    >
      <TabsList variant="underline" aria-label={t("What changes")}>
        {SCENES.map((item) => (
          <TabsTrigger
            key={item.id}
            value={item.id}
            className="after:hidden"
            // The tab that's already picked doesn't change the value, so a click on it plays its scene again here.
            onClick={() => item.id === scene.id && pick(item.id)}
          >
            {t(item.label)}
            {item.id === scene.id ? (
              <span
                data-slot="scene-progress"
                aria-hidden
                className="absolute inset-x-0 bottom-0 h-0.5 origin-left rounded-full bg-dc-strong"
                style={{ transform: reduce ? "none" : `scaleX(${progress(tour, lens[tour.index])})` }}
              />
            ) : null}
          </TabsTrigger>
        ))}
      </TabsList>
      {SCENES.map((item) => (
        // flex-none: the column beside it is taller, and the panel would stretch, so its ring wouldn't fit the window.
        <TabsContent key={item.id} value={item.id} className="flex-none rounded-[10px]">
          {item.id === scene.id ? (
            <div
              role="img"
              aria-label={translateMessage("{value1}, with {value2}", { value1: t(item.label), value2: t(own ? "your own app" : "Camel's app") })}
              className={cn("grid h-[260px] transition-opacity ease-out", leaving && "opacity-0")}
              style={{ transitionDuration: `${FADE_MS}ms` }}
            >
              <div
                key={item.id + app}
                className="relative flex min-h-0 animate-in flex-col overflow-hidden rounded-[10px] border border-dc-window-border bg-dc-window text-[13px] leading-[1.35] duration-300 fade-in select-none"
              >
                <SceneBar id={item.id} channel={kind.channel} who={appAuthor({ own, appName, look, camel }).name} />
                <View own={own} name={name} appName={appName} look={look} camelLook={camelLook} camel={camel} kind={kind} me={me} t={tour.t} />
              </div>
            </div>
          ) : null}
        </TabsContent>
      ))}
    </Tabs>
  );
}

function SceneBar({ id, channel, who }: { id: SceneId; channel: string; who: string }) {
  return (
    <div className="flex h-[34px] flex-none items-center gap-1.5 border-b border-[#26272c] px-3 font-semibold text-dc-strong">
      {id === "dms" ? <AtSign className="size-[15px] text-muted-foreground" /> : <Hash className="size-[15px] text-muted-foreground" />}
      {id === "dms" ? who : channel}
    </div>
  );
}
