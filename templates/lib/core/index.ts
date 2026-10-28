// lib/core: what every module of this bot is built on (README.md says how). Import from here:
//   import { compose, defineModule, STOP, card, fitText } from "./lib/core/index.ts";
export { compose, type Composed } from "./compose.ts";
export {
  defineModule, STOP,
  type AnyModule, type Core, type Job, type Lane, type Module, type ModuleTool, type PostProblem, type PostResult, type PostTarget,
  type Setting, type SettingValue, type SettingValues, type Settings, type Stop, type Timer, type TimerInput, type TimerRef,
} from "./module.ts";
export { fitMessage } from "./post.ts";
export { hasAnyRole } from "./people.ts";
export { commandPath } from "./help.ts";
export { COLORS, card, idParts, pageOf, pager, privately, type CardOptions } from "./ui.ts";
export {
  LIMITS, channelMention, errorText, escapeMarkdown, fillTemplate, fitText, formatDuration, formatNumber, joinList, parseDuration,
  plural, progressBar, roleMention, timestamp, userMention,
} from "./text.ts";
