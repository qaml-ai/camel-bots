import { Check } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useI18n } from "@/i18n";
import "./in-discord.css";

export function CopyField({ value, onCopied, failure }: { value: string; onCopied?: () => void; failure?: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
    } catch {
      toast.error(failure ?? t("Couldn't copy. Select the link and copy it yourself."));
      return;
    }
    setCopied(true);
    onCopied?.();
  };
  return <div className="cf">
    <input className="v" value={value} aria-label={value} readOnly onFocus={e => e.target.select()} />
    <button type="button" className={`btn ${copied ? "done" : "blurple"}`} onClick={() => void copy()}>
      {copied && <Check aria-hidden size={14} />}{copied ? t("Copied") : t("Copy")}
    </button>
  </div>;
}
