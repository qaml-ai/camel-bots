// lib/core: what every module of this bot is built on (README.md says how). Import from here:
//   import { compose, defineModule, STOP, card, fitText } from "./lib/core/index.ts";
export { COMMAND_NAMES, compose, type Composed } from "./compose.ts";
export { CORE_VERSION } from "./version.ts";
export {
  defineModule, STOP,
  type AnyModule, type Core, type GeneralKey, type Job, type Lane, type Listener, type Module, type ModulePageData, type ModulePageMethod,
  type IdRules, type IdsCheck, type ModuleTool, type ModuleUi, type PageCaller, type PostProblem, type PostResult,
  type PostTarget, type Raid, type RaidStart, type Setting, type SettingValue, type SettingValues, type Settings, type Stop, type Sweep, type Timer,
  type TimerInput, type TimerRef,
} from "./module.ts";
export type { AnswerOf, Answers, Apis, EventName, Events, Person, RobloxAccount, RobloxCheck, TicketInfo, TicketOpen } from "./events.ts";
export { classifyRefusal, fitMessage } from "./post.ts";
// A Discord call that threw because camel or Discord said "slow down" or was briefly out: retry later, don't count it.
export { isBusy, isDayBudget } from "./guard.ts";
// A kick or ban refused past Camel's app's limit: the words for staff (null for any other error).
export { kickBanLimit } from "./guard.ts";
export { hasAnyRole } from "./people.ts";
export { commandPath } from "./help.ts";
export { COLORS, card, idParts, pageOf, pager, privately, type CardOptions } from "./ui.ts";
export {
  LIMITS, channelMention, errorText, escapeMarkdown, fillTemplate, fitText, formatDuration, formatNumber, joinList, parseDuration,
  plural, progressBar, roleMention, timestamp, userMention,
} from "./text.ts";
export { canonicalZone, localDate, nextRepeat, zoneOffset, zonedParts, zonedTime, type LocalTime, type Repeat, type When } from "./time.ts";
export { parseWhen, type WhenError, type WhenOptions } from "./when.ts";
