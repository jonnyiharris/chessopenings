import type { Color, Line, MoveRecord, Side } from '../data/types';
import { fenAfterUci, moveMatches } from './review-session';

export type WalkthroughPhase = 'prompt' | 'feedback' | 'complete';

export interface WalkthroughState {
  line: Line;
  learnerColor: Color;
  /** Index of the next move to play; opponent moves before this are skipped automatically. */
  index: number;
  phase: WalkthroughPhase;
  attemptUci: string | null;
  correct: boolean | null;
  revealed: boolean;
  mistakes: number;
}

export function sideForColor(color: Color): Side {
  return color === 'white' ? 'w' : 'b';
}

function skipOpponentMoves(line: Line, startIndex: number, learnerColor: Color): number {
  const learnerSide = sideForColor(learnerColor);
  let index = startIndex;
  while (index < line.moves.length && line.moves[index].side !== learnerSide) {
    index += 1;
  }
  return index;
}

export function createWalkthrough(line: Line, learnerColor: Color): WalkthroughState {
  const index = skipOpponentMoves(line, 0, learnerColor);
  return {
    line,
    learnerColor,
    index,
    phase: index >= line.moves.length ? 'complete' : 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
    mistakes: 0,
  };
}

export function currentWalkthroughMove(state: WalkthroughState): MoveRecord | undefined {
  return state.line.moves[state.index];
}

/**
 * The position after the move the learner actually played, or null when there
 * is nothing meaningful to show (no attempt, a reveal, or an illegal move).
 * This is what keeps a wrong move on the board instead of replacing it with the
 * move the line wanted.
 */
export function attemptBoardFen(state: WalkthroughState): string | null {
  if (state.phase !== 'feedback' || !state.attemptUci) return null;
  const move = currentWalkthroughMove(state);
  if (!move) return null;
  return fenAfterUci(move.fenBefore, state.attemptUci);
}

/** True when the board is showing the learner's own (wrong) move. */
export function isShowingWrongAttempt(state: WalkthroughState): boolean {
  return state.phase === 'feedback' && state.correct === false && !state.revealed && !!state.attemptUci;
}

export function walkthroughBoardFen(state: WalkthroughState): string {
  const move = currentWalkthroughMove(state);
  if (!move) {
    const lastMove = state.line.moves[state.line.moves.length - 1];
    return lastMove ? lastMove.fenAfter : 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
  }
  if (state.phase !== 'feedback') return move.fenBefore;
  // A wrong move keeps its own position on the board so the highlighted square
  // and the note explain the move that was actually played.
  if (isShowingWrongAttempt(state)) {
    const attempted = attemptBoardFen(state);
    if (attempted) return attempted;
  }
  return move.fenAfter;
}

export function walkthroughExpectedMove(state: WalkthroughState): MoveRecord | undefined {
  return currentWalkthroughMove(state);
}

export function submitWalkthroughAttempt(
  state: WalkthroughState,
  attemptedUci: string,
): WalkthroughState {
  if (state.phase !== 'prompt') return state;
  const move = currentWalkthroughMove(state);
  if (!move) return state;

  const correct = moveMatches(move.uci, attemptedUci);
  return {
    ...state,
    phase: 'feedback',
    attemptUci: attemptedUci.toLowerCase(),
    correct,
    revealed: false,
    mistakes: correct ? state.mistakes : state.mistakes + 1,
  };
}

export function revealWalkthrough(state: WalkthroughState): WalkthroughState {
  if (state.phase !== 'prompt') return state;
  return {
    ...state,
    phase: 'feedback',
    attemptUci: null,
    correct: false,
    revealed: true,
    mistakes: state.mistakes + 1,
  };
}

/** True when answering the current move finishes the learner's part of the line. */
export function isFinalLearnerMove(state: WalkthroughState): boolean {
  const nextIndex = skipOpponentMoves(state.line, state.index + 1, state.learnerColor);
  return nextIndex >= state.line.moves.length;
}

/** Return from feedback to the same prompt without advancing or extra penalty. */
export function retryWalkthrough(state: WalkthroughState): WalkthroughState {
  if (state.phase !== 'feedback') return state;
  return {
    ...state,
    phase: 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
  };
}

export function advanceWalkthrough(state: WalkthroughState): WalkthroughState {
  if (state.phase !== 'feedback') return state;
  const nextIndex = skipOpponentMoves(state.line, state.index + 1, state.learnerColor);
  const complete = nextIndex >= state.line.moves.length;
  return {
    ...state,
    index: nextIndex,
    phase: complete ? 'complete' : 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
  };
}

function previousLearnerIndex(state: WalkthroughState, fromIndex: number): number | null {
  const learnerSide = sideForColor(state.learnerColor);
  for (let index = Math.min(fromIndex - 1, state.line.moves.length - 1); index >= 0; index -= 1) {
    if (state.line.moves[index].side === learnerSide) return index;
  }
  return null;
}

export function canStepBackWalkthrough(state: WalkthroughState): boolean {
  const fromIndex = state.phase === 'complete' ? state.line.moves.length : state.index;
  return previousLearnerIndex(state, fromIndex) !== null;
}

/**
 * Rewind to the previous learner decision point so the move can be tried again.
 * Mistakes already made during this walkthrough are kept; Restart line resets them.
 */
export function stepBackWalkthrough(state: WalkthroughState): WalkthroughState {
  const fromIndex = state.phase === 'complete' ? state.line.moves.length : state.index;
  const previous = previousLearnerIndex(state, fromIndex);
  if (previous === null) return state;
  return {
    ...state,
    index: previous,
    phase: 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
  };
}

export function learnerMoveCounts(state: WalkthroughState): { found: number; total: number } {
  const learnerSide = sideForColor(state.learnerColor);
  const total = state.line.moves.filter((move) => move.side === learnerSide).length;
  const previous = state.line.moves
    .slice(0, state.index)
    .filter((move) => move.side === learnerSide).length;
  const found = previous + (state.phase === 'feedback' ? 1 : 0);
  return { found, total };
}
