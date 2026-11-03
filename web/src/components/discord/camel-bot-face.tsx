import type { CamelBotProfile } from "@/api";
import { cn } from "@/lib/utils";
import { CamelAvatar } from "./camel-mark";

import { useI18n } from "@/i18n";
/** camelBot's own picture, `size` px: its Discord avatar, or the camel mark while that isn't known. */
export function CamelBotFace({ camel, size, className }: { camel: CamelBotProfile; size: number; className?: string }) {
  const { t } = useI18n();
  if (camel.avatarUrl) return <img src={camel.avatarUrl} alt={t("")} className={cn("shrink-0 rounded-full object-cover", className)} style={{ width: size, height: size }} />;
  return <CamelAvatar className={className} style={{ width: size, height: size }} />;
}
