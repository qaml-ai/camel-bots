import {
  Activity, AtSign, Ban, Bell, BookOpen, Bot, Calendar, CircleCheck, CircleHelp, Clock, Coins, Crown, Dice5, Flag, Flame, Gamepad2, Gavel, Gem, Gift, Globe, Hash,
  Heart, Hourglass, Info, Lock, Mail, Medal, Megaphone, MessageSquare, MessagesSquare, Mic, Music, PartyPopper, ScrollText, Server, Settings, Shield, ShieldAlert,
  ShieldCheck, Sparkles, Star, Swords, Target, Ticket, Timer, TrendingDown, TrendingUp, TriangleAlert, Trophy, User, UserCheck, UserMinus, UserPlus, Users,
  Wallet, Zap, type LucideIcon,
} from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Kit 3's icons (docs/design/pages.md, Kit 3; spec 5): `icon="trophy"` on a Stat, a Section's title or a Progress. The
 * name is one of a fixed list of lucide names (`PAGE_ICONS` in src/shared/pages/tree.ts), never a URL or a picture,
 * and each one is imported here by name, so nothing a bot writes chooses what is loaded. A name that is not on the list
 * draws nothing, as an older tab does.
 */
const ICONS: Readonly<Record<string, LucideIcon>> = {
  users: Users, user: User, "user-plus": UserPlus, "user-minus": UserMinus, "user-check": UserCheck, "message-square": MessageSquare,
  "messages-square": MessagesSquare, hash: Hash, "at-sign": AtSign, shield: Shield, "shield-check": ShieldCheck, "shield-alert": ShieldAlert, ban: Ban,
  gavel: Gavel, ticket: Ticket, coins: Coins, wallet: Wallet, gem: Gem, gift: Gift, "party-popper": PartyPopper, trophy: Trophy, medal: Medal, crown: Crown,
  star: Star, heart: Heart, flame: Flame, zap: Zap, sparkles: Sparkles, target: Target, clock: Clock, calendar: Calendar, timer: Timer, hourglass: Hourglass,
  "trending-up": TrendingUp, "trending-down": TrendingDown, activity: Activity, server: Server, "gamepad-2": Gamepad2, "dice-5": Dice5, swords: Swords,
  music: Music, mic: Mic, bell: Bell, megaphone: Megaphone, mail: Mail, "book-open": BookOpen, "scroll-text": ScrollText, "circle-help": CircleHelp, info: Info,
  "circle-check": CircleCheck, "triangle-alert": TriangleAlert, lock: Lock, flag: Flag, settings: Settings, bot: Bot, globe: Globe,
};

/** The names this tab draws. */
export const PAGE_ICON_NAMES: readonly string[] = Object.keys(ICONS);

/** The icon a prop names, when it names one of ours. */
export const pageIconOf = (name: unknown): LucideIcon | null => (typeof name === "string" && Object.hasOwn(ICONS, name) ? ICONS[name]! : null);

/**
 * One of a page's icons: small and muted, beside the words it goes with, as Discord sets an icon beside a setting's
 * name. It says nothing a screen reader needs (the words beside it say it), so it is hidden from one. Its size and
 * colour are the place's (index.css, `dash-icon`); `className` adds to them.
 */
export function PageIcon({ name, className }: { name: unknown; className?: string }) {
  const Icon = pageIconOf(name);
  return Icon ? <Icon aria-hidden="true" focusable="false" className={cn("dash-icon", className)} /> : null;
}
