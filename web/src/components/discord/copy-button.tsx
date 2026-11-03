import { useI18n as useMessageTranslation } from "@/i18n";
import { Check, Copy } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";

/** A small Copy button for something we give them to paste on Discord. */
export function CopyButton({ text, label }: { text: string; label: string }) {
  const { t: translateMessage } = useMessageTranslation();
  const [copied, setCopied] = useState(false);
  const [failed, setFailed] = useState(false);
  return (
    <Button
      type="button"
      variant="grey"
      className="h-6 gap-1 px-2 text-[12px]"
      aria-label={copied ? translateMessage("{value1} copied", { value1: label }) : translateMessage("Copy {value1}", { value1: label })}
      onClick={() =>
        void navigator.clipboard.writeText(text).then(
          () => {
            setCopied(true);
            setFailed(false);
            window.setTimeout(() => setCopied(false), 2000);
          },
          () => setFailed(true),
        )
      }
    >
      {copied ? <Check aria-hidden className="size-3" strokeWidth={3} /> : <Copy aria-hidden className="size-3" />}
      {copied ? translateMessage("Copied") : failed ? translateMessage("Select it and copy") : translateMessage("Copy")}
    </Button>
  );
}

