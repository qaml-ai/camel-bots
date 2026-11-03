import { StartFromLink } from "./start-idea";

/** The same terms, waiting, errors and chat handoff as an idea link. */
export function StartFromTemplate({ start }: { start: string }) {
  return <StartFromLink id={start} kind="template" />;
}
