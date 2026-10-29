/**
 * A version's label (#499): a name its owner or camel-builder gives a release, such as "1.1" or "2.0-beta", shown beside
 * its number. The number stays what a version is (rollback, files, the API's paths); a label is optional, unique per bot
 * (ignoring case), and can be changed or taken off later. It is never only digits, so it can't be read as another
 * version's number.
 *
 * No imports: the web app imports this file too, as `@shared/version-label`.
 */

export const VERSION_LABEL = Object.freeze({ max: 20 });
const RULE = /^[A-Za-z0-9][A-Za-z0-9._+-]*$/;

/** Why `label` can't be a version's label, or null when it can. */
export function labelProblem(label: string): string | null {
  if (!label.length || label.length > VERSION_LABEL.max || !RULE.test(label)) return `A label is 1 to ${VERSION_LABEL.max} letters, digits, ".", "-", "_" or "+", starting with a letter or digit (like 1.1 or 2.0-beta)`;
  if (/^\d+$/.test(label)) return `A label isn't only digits (that reads as a version number): try ${label}.0`;
  return null;
}

/** A version as people read it: "version 5 (1.1)", or "version 5" without a label; `short`: "v5 (1.1)". */
export function versionName(version: number, label: string | null | undefined, options: { short?: boolean; capital?: boolean } = {}): string {
  const name = options.short ? `v${version}` : `${options.capital ? "Version" : "version"} ${version}`;
  return label ? `${name} (${label})` : name;
}
