import { useI18n as useMessageTranslation } from "@/i18n";
import { ABOUT_ME_MAX, type AboutMeApp } from "@shared/made-with";
import { ImagePlus } from "lucide-react";
import { useId, useRef, useState, type ReactNode } from "react";
import { errorText } from "@/api/queries";
import { AboutMeNotes } from "@/components/discord/made-with";
import { Button } from "@/components/ui/button";
import { profileImage } from "@/lib/look";
import { cn } from "@/lib/utils";
import { FieldLabel } from "./step-head";

import {T, useI18n} from "@/i18n";

/** A field's label with "Optional" beside it. */
function OptionalLabel({ id, children }: { id?: string; children: ReactNode }) {
  return (
    <span className="flex items-baseline gap-2">
      <FieldLabel id={id}>{children}</FieldLabel>
      <span className="text-xs text-muted-foreground"><T source={"Optional"} /></span>
    </span>
  );
}

/**
 * "Name your bot"'s optional part of its look in Discord, under its name and picture: a banner and an About me, which
 * its profile shows when someone clicks its name. The same upload, shrinking and limits as Settings: the About me's is
 * a hard stop (ABOUT_ME_MAX, what fits before the line Camel adds at its end), with the made-with hint and a quiet
 * count near it (AboutMeNotes). `later` says where they change afterwards.
 */
export function LookFields({ banner, onBanner, about, onAbout, app, later, fieldClassName }: {
  /** The banner it will have (a picked one, or its own app's in Discord now), or none. */
  banner: string | null;
  /** A picked banner, or null for none. */
  onBanner: (banner: string | null) => void;
  about: string;
  onAbout: (about: string) => void;
  /** Which limit its About me has: Camel's app's or an own app's. */
  app: AboutMeApp;
  later: ReactNode;
  /** The About me box's colours, as the step's Name field has them. */
  fieldClassName?: string;
}) {
  const { t: translateMessage } = useMessageTranslation();
  const { t } = useI18n();
  const file = useRef<HTMLInputElement>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const bannerId = useId();
  const aboutNotesId = useId();
  return (
    <>
      <div className="grid gap-1.5">
        <OptionalLabel id={bannerId}><T source={"Banner"} /></OptionalLabel>
        <div role="group" aria-labelledby={bannerId} className="flex flex-wrap items-center gap-2">
          {banner ? <img src={banner} alt={t("")} className="aspect-[5/2] h-10 rounded-md object-cover" /> : null}
          <Button
            variant="ghost"
            className="h-10 gap-1.5 rounded-full border border-dashed border-[#4e5058] px-3.5 text-[13px] text-foreground hover:border-foreground hover:text-dc-strong"
            onClick={() => file.current?.click()}
          >
            <ImagePlus className="size-4" />
            {banner ? translateMessage("Change the banner") : translateMessage("Add a banner")}
          </Button>
          {banner ? (
            <Button variant="text-link" className="h-10 px-2 text-[13px]" onClick={() => onBanner(null)}>
               <T source={"Remove the banner"} /> </Button>
          ) : null}
          <input
            ref={file}
            type="file"
            name="banner"
            accept="image/png,image/jpeg,image/gif,image/webp"
            className="sr-only"
            tabIndex={-1}
            aria-hidden
            onChange={async (event) => {
              const picked = event.target.files?.[0];
              event.target.value = "";
              if (!picked) return;
              setProblem(null);
              try {
                onBanner(await profileImage(picked, "banner"));
              } catch (error) {
                setProblem(errorText(error));
              }
            }}
          />
        </div>
        <p role="alert" className="text-[13px] text-dc-red-text empty:hidden">
          {problem}
        </p>
      </div>
      <div className="grid gap-1">
        <label className="grid gap-1.5">
          <OptionalLabel><T source={"About me"} /></OptionalLabel>
          <textarea
            rows={2}
            maxLength={ABOUT_ME_MAX[app]}
            value={about}
            placeholder={t("What it does, in a line or two.")}
            aria-describedby={aboutNotesId}
            onChange={(event) => onAbout(event.target.value)}
            className={cn(
              "resize-none rounded-lg border border-input bg-dc-field px-2.5 py-2 text-base text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-brand",
              fieldClassName,
            )}
          />
        </label>
        <AboutMeNotes id={aboutNotesId} text={about} app={app} />
      </div>
      <p className="-mt-1 text-[13px] text-muted-foreground">{later}</p>
    </>
  );
}
