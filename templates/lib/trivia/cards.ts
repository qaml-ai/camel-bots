// What a round shows: the lobby, the question card (open, hinted, revealed) and the end card, as Components V2 cards.
// Change the look here; the words are in copy.ts.
import type { Button, LayoutMessage, Row } from "camel-bots";
import { COLORS, card, escapeMarkdown, fitText, timestamp } from "../core/index.ts";
import { categoryName } from "./bank.ts";
import { COPY, DIFFICULTY_NAMES } from "./copy.ts";
import { hintPattern } from "./judge.ts";
import type { Asked } from "./questions.ts";
import type { Round } from "./rounds.ts";

/** Commands the cards name, as people type them (core.command). */
export interface Names { play: string; stop: string; questions: string }

/** A player's round: points, right answers, best streak, time to answer right. */
export interface Result { user_id: string; name: string; points: number; correct: number; streak: number; time: number }

const categoryTitle = (round: Round) =>
  round.topic ? COPY.lobbyTitle.topic(escapeMarkdown(round.topic)) : round.category === "own" ? COPY.lobbyTitle.own : COPY.lobbyTitle.category(categoryName(round.category));

export function lobbyCard(round: Round, names: Names): LayoutMessage {
  const describe = round.mode === "typed" ? COPY.lobbyTyped : COPY.lobbyButtons;
  // The server's own questions have no difficulty to speak of.
  const level = round.category === "own" ? "" : round.difficulty;
  return card({
    title: categoryTitle(round),
    text: [
      describe(round.total, level),
      round.state === "writing" ? COPY.writing : COPY.firstComes(timestamp(round.due_at)),
      ...round.note.split("\n"),
      COPY.startedBy(escapeMarkdown(round.starter_name), names.stop),
    ],
  });
}

/** A question card: open (with its deadline), with a hint, or revealed (`reveal`: its last lines). */
export function questionCard(round: Round, n: number, asked: Asked, state: { closesAt: number; hinted?: boolean; reveal?: string[] }): LayoutMessage {
  const head = COPY.questionHead(n, round.total, escapeMarkdown(asked.cat), DIFFICULTY_NAMES[asked.d]);
  const buttons: Row | null = asked.typed ? null : {
    type: "row",
    components: asked.options.map((option, index): Button => ({
      type: "button", customId: `trivia:a:${round.round_id}:${n}:${index}`, label: fitText(option, 80),
      style: state.reveal && index === asked.right ? "success" : "secondary", ...(state.reveal ? { disabled: true } : {}),
    })),
  };
  const hint = state.hinted ? hintPattern(asked.a) : null;
  const ends = asked.typed ? COPY.endsTyped(timestamp(state.closesAt)) : COPY.endsButtons(timestamp(state.closesAt));
  const layout = card({ text: [head, `### ${escapeMarkdown(asked.q)}`], rows: [buttons] });
  const box = layout.layout[0]!;
  if (box.type === "container") {
    if (hint) box.components.push({ type: "text", content: COPY.hint(hint.pattern, hint.letters) });
    for (const line of state.reveal ?? [ends]) box.components.push({ type: "text", content: line });
  }
  return layout;
}

/** What a reveal says, in order: who got it, the answer, then the `why` and the AI note. */
export function revealLines(asked: Asked, seen: {
  answered: number; right: number; fastest: { name: string; ms: number } | null;
  winner: { name: string; guess: string; ms: number; judged: boolean } | null; aiNote: boolean; unchecked?: boolean;
}): string[] {
  const answer = escapeMarkdown(asked.a);
  const lines = [
    seen.winner ? (seen.winner.judged ? COPY.typedJudged(escapeMarkdown(seen.winner.name), escapeMarkdown(seen.winner.guess), answer) : COPY.typedWinner(escapeMarkdown(seen.winner.name), seen.winner.ms, answer))
      : !seen.answered ? COPY.noAnswers(answer)
      : !seen.right ? COPY.nobodyGot(answer)
      : COPY.revealGot(answer, seen.right, seen.answered) + (seen.fastest ? COPY.fastest(escapeMarkdown(seen.fastest.name), seen.fastest.ms) : ""),
  ];
  if (asked.why) lines.push(COPY.why(escapeMarkdown(asked.why)));
  if (seen.aiNote) lines.push(COPY.aiChecksOff);
  else if (seen.unchecked) lines.push(COPY.aiChecksBusy);
  return lines;
}

/** The end card: who won, the top 10, Play again, the leaderboard, and a select to report a wrong question. */
export function endCard(round: Round, results: readonly Result[], asked: ReadonlyArray<{ n: number; key: string; q: string }>, how: "done" | "quiet" | "away" | "stopped", names: Names, by?: string): LayoutMessage {
  const top = results[0];
  const scored = results.filter(result => result.points > 0);
  const title = how === "done" ? (results.length >= 2 && top && top.points > 0 ? COPY.wins(escapeMarkdown(top.name)) : COPY.roundOverTitle) : COPY.roundStoppedTitle;
  const intro = how === "stopped" ? (round.n === 0 ? COPY.stoppedFirst(escapeMarkdown(by ?? "")) : COPY.stoppedBy(escapeMarkdown(by ?? ""), round.n)) : how === "quiet" ? COPY.quiet(names.play) : how === "away" ? COPY.away
    : results.length === 1 && top ? COPY.soloScore(escapeMarkdown(top.name), top.points, top.correct, round.n) : "";
  const lines = results.length < 2 ? [] : scored.slice(0, 10).map((result, index) => COPY.placeLine(index + 1, escapeMarkdown(result.name), result.points, result.correct));
  const streaker = [...results].sort((a, b) => b.streak - a.streak)[0];
  const foot = results.length ? COPY.played(results.length) + (streaker && streaker.streak >= 3 ? COPY.bestStreak(escapeMarkdown(streaker.name), streaker.streak) : "") : "";
  const rows: Row[] = [{ type: "row", components: [
    { type: "button", customId: `trivia:again:${round.round_id}`, label: COPY.playAgain, style: "primary" },
    { type: "button", customId: "trivia:board", label: COPY.leaderboard, style: "secondary" },
  ] }];
  if (asked.length) {
    rows.push({ type: "row", components: [{
      type: "select", customId: `trivia:report:${round.round_id}`, placeholder: COPY.reportPlaceholder,
      options: asked.slice(-25).map(question => ({ label: fitText(`Q${question.n} · ${fitText(question.q, 90)}`, 100), value: question.key })),
    }] });
  }
  return card({ title, text: [intro, lines.join("\n"), foot], rows, color: COLORS.brand });
}
