import type { Color, Line, MoveRecord, Side } from '../data/types';
import { fenAfterUci, moveMatches } from './review-session';
import {
  buildBranchTree,
  edgeForMove,
  makeRng,
  nodeAt,
  optionsAt,
  pickBranch,
  type BranchNode,
} from './branch-walk';

export type WalkthroughPhase = 'prompt' | 'feedback' | 'complete';

/**
 * Extra state for a branching walk over a whole opening.
 *
 * `line` still holds the resolved moves, so the existing rendering works
 * unchanged; `branch` only says where those moves came from and what the next
 * split looks like.
 */
export interface BranchWalk {
  root: BranchNode;
  rng: () => number;
  /** Set when the opponent was given a choice, so the UI can say which way it went. */
  note: string | null;
}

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
  /** Present only when walking an opening's branches rather than a single line. */
  branch?: BranchWalk;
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
 * Append moves until the learner has something to play, or the tree runs out.
 *
 * Opponent splits are decided here, at random. The learner's move is appended
 * as the prompt, so `currentWalkthroughMove` keeps working, but every option at
 * that node is accepted by `submitWalkthroughAttempt`.
 */
function resolveBranchPending(state: WalkthroughState): WalkthroughState {
  const branch = state.branch;
  if (!branch) return state;

  const learnerSide = sideForColor(state.learnerColor);
  const moves = [...state.line.moves];
  let node = nodeAt(branch.root, moves);
  if (!node) return { ...state, index: moves.length, phase: 'complete' as const };
  let note = branch.note;

  for (;;) {
    if (node.options.size === 0) {
      return {
        ...state,
        line: { ...state.line, moves },
        index: moves.length,
        phase: 'complete' as const,
        branch: { ...branch, note },
      };
    }

    if (node.side !== learnerSide) {
      const options = optionsAt(node);
      const chosen = pickBranch(node, branch.rng);
      if (!chosen) return { ...state, index: moves.length, phase: 'complete' as const };
      note =
        options.length > 1
          ? `${node.side === 'w' ? 'White' : 'Black'} chose ${chosen.san} here; this walk could also have gone ${options
              .filter((option) => option.uci !== chosen.uci)
              .map((option) => option.san)
              .join(' or ')}.`
          : note;
      moves.push(chosen.record);
      node = chosen.child;
      continue;
    }

    const first = optionsAt(node)[0];
    if (!first) return { ...state, index: moves.length, phase: 'complete' as const };
    moves.push(first.record);
    return {
      ...state,
      line: { ...state.line, moves },
      index: moves.length - 1,
      phase: 'prompt' as const,
      attemptUci: null,
      correct: null,
      revealed: false,
      branch: { ...branch, note },
    };
  }
}

/** Start a branching walk over every line of an opening. */
export function createBranchWalk(
  lines: Line[],
  learnerColor: Color,
  seed = Date.now(),
  name = lines[0]?.name ?? 'Opening',
  description = 'Every line at once: you choose at your moves, the opponent picks at random.',
): WalkthroughState {
  const tree = buildBranchTree(lines);
  const line: Line = {
    id: `branch:${lines.map((entry) => entry.id).join(',')}`,
    openingId: lines[0]?.openingId ?? '',
    name,
    description,
    learnerColor,
    moves: [],
  };
  const state: WalkthroughState = {
    line,
    learnerColor,
    index: 0,
    phase: 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
    mistakes: 0,
    branch: { root: tree, rng: makeRng(seed), note: null },
  };
  return resolveBranchPending(state);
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

  // In a branch walk every option at this node is a correct answer, and the
  // walk follows the one actually played.
  const parent = state.branch ? nodeAt(state.branch.root, state.line.moves.slice(0, state.index)) : null;
  const correct = state.branch
    ? Boolean(parent && edgeForMove(parent, attemptedUci))
    : moveMatches(move.uci, attemptedUci);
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
  // In a branch walk the remaining length is unknown until the tree resolves,
  // so the walk reports completion itself after the move is answered.
  if (state.branch) return false;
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

  if (state.branch) {
    // Follow the move actually played when it is in the repertoire, otherwise
    // the one that was on screen, then carry on resolving the tree.
    const moves = [...state.line.moves];
    const parent = nodeAt(state.branch.root, moves.slice(0, state.index));
    const played = state.correct && state.attemptUci ? state.attemptUci : moves[state.index]?.uci;
    const edge = parent && played ? edgeForMove(parent, played) : null;
    if (!edge) {
      return { ...state, phase: 'complete', index: moves.length };
    }
    moves[state.index] = edge.record;
    return resolveBranchPending({
      ...state,
      line: { ...state.line, moves },
      phase: 'prompt',
      attemptUci: null,
      correct: null,
      revealed: false,
    });
  }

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

  if (state.branch) {
    // Drop everything from the previous decision onwards and let the tree
    // re-resolve, so the opponent's random replays cannot leave stale moves.
    return resolveBranchPending({
      ...state,
      line: { ...state.line, moves: state.line.moves.slice(0, previous) },
      phase: 'prompt',
      attemptUci: null,
      correct: null,
      revealed: false,
    });
  }

  return {
    ...state,
    index: previous,
    phase: 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
  };
}

/**
 * The move immediately before the pending one — normally the opponent's reply,
 * which the board already shows as played. The board marks it so it does not
 * appear from nowhere.
 */
export function previousWalkthroughMove(state: WalkthroughState): MoveRecord | undefined {
  const fromIndex = state.phase === 'complete' ? state.line.moves.length : state.index;
  if (fromIndex <= 0) return undefined;
  return state.line.moves[fromIndex - 1];
}

export function learnerMoveCounts(state: WalkthroughState): { found: number; total: number } {
  const learnerSide = sideForColor(state.learnerColor);
  const previous = state.line.moves
    .slice(0, state.index)
    .filter((move) => move.side === learnerSide).length;
  const found = previous + (state.phase === 'feedback' ? 1 : 0);
  // A branch walk has no fixed length: total is unknown, so report it as found.
  if (state.branch) return { found, total: found };
  const total = state.line.moves.filter((move) => move.side === learnerSide).length;
  return { found, total };
}
