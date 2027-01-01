import { describe, expect, it } from 'vitest';
import { fenAfterUci } from '../src/lib/review-session';
import {
  advanceWalkthrough,
  attemptBoardFen,
  canStepBackWalkthrough,
  createWalkthrough,
  currentWalkthroughMove,
  isShowingWrongAttempt,
  learnerMoveCounts,
  retryWalkthrough,
  revealWalkthrough,
  stepBackWalkthrough,
  submitWalkthroughAttempt,
  walkthroughBoardFen,
} from '../src/lib/walkthrough-session';
import type { Color, Line, MoveRecord } from '../src/data/types';

const initialFen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function mv(ply: number, side: 'w' | 'b', san: string, uci: string, explanation = `Explanation ${ply}`): MoveRecord {
  return {
    ply,
    side,
    san,
    uci,
    fenBefore: initialFen,
    fenAfter: initialFen,
    explanation,
  };
}

const line: Line = {
  id: 'test/line',
  openingId: 'test',
  name: 'Test line',
  description: 'A test line',
  learnerColor: 'white',
  moves: [
    mv(1, 'w', 'e4', 'e2e4'),
    mv(2, 'b', 'e5', 'e7e5'),
    mv(3, 'w', 'Nf3', 'g1f3'),
    mv(4, 'b', 'Nc6', 'b8c6'),
    mv(5, 'w', 'Bc4', 'f1c4'),
  ],
};

function start(color: Color = 'white') {
  return createWalkthrough(line, color);
}

describe('walkthrough session', () => {
  it('starts on the learner colour', () => {
    const white = start('white');
    expect(white.index).toBe(0);
    expect(white.phase).toBe('prompt');
    expect(currentWalkthroughMove(white)?.san).toBe('e4');

    const black = start('black');
    expect(black.index).toBe(1);
    expect(black.phase).toBe('prompt');
    expect(currentWalkthroughMove(black)?.san).toBe('e5');
    expect(walkthroughBoardFen(black)).toBe(initialFen);
    expect(learnerMoveCounts(white)).toEqual({ found: 0, total: 3 });
    expect(learnerMoveCounts(black)).toEqual({ found: 0, total: 2 });
  });

  it('keeps the wrong move on the board, counts a mistake, and supports retry', () => {
    const state = start('white');
    const wrong = submitWalkthroughAttempt(state, 'e2e3');

    expect(wrong.phase).toBe('feedback');
    expect(wrong.correct).toBe(false);
    expect(wrong.mistakes).toBe(1);
    // The board must show the position after the move the learner played, not
    // the position after the move the line wanted.
    expect(isShowingWrongAttempt(wrong)).toBe(true);
    expect(walkthroughBoardFen(wrong)).toBe(fenAfterUci(initialFen, 'e2e3'));
    expect(walkthroughBoardFen(wrong)).not.toBe(wrong.line.moves[0].fenAfter);
    expect(attemptBoardFen(wrong)).toBe(walkthroughBoardFen(wrong));
    expect(learnerMoveCounts(wrong)).toEqual({ found: 1, total: 3 });

    const retried = retryWalkthrough(wrong);
    expect(retried.phase).toBe('prompt');
    expect(retried.index).toBe(0);
    expect(retried.correct).toBeNull();
    expect(retried.mistakes).toBe(1);
    expect(isShowingWrongAttempt(retried)).toBe(false);
    expect(walkthroughBoardFen(retried)).toBe(initialFen);

    const correct = submitWalkthroughAttempt(retried, 'E2E4');
    expect(correct.correct).toBe(true);
    expect(correct.mistakes).toBe(1);
    // A right answer shows the line's own position, with no mistake styling.
    expect(isShowingWrongAttempt(correct)).toBe(false);
    expect(walkthroughBoardFen(correct)).toBe(correct.line.moves[0].fenAfter);
  });

  it('shows the line position when the answer is revealed rather than played', () => {
    const state = start('white');
    const revealed = revealWalkthrough(state);
    expect(revealed.revealed).toBe(true);
    // Nothing was played, so nothing is drawn as the learner's own mistake.
    expect(isShowingWrongAttempt(revealed)).toBe(false);
    expect(attemptBoardFen(revealed)).toBeNull();
    expect(walkthroughBoardFen(revealed)).toBe(revealed.line.moves[0].fenAfter);
  });

  it('falls back to the line position when the attempt cannot be applied', () => {
    const state = start('white');
    // A legal board position is required for a UCI to make sense; simulate a
    // corrupt attempt by mutating the state the way a bad restore might.
    const corrupt = { ...submitWalkthroughAttempt(state, 'e2e3'), attemptUci: 'zz99' };
    expect(attemptBoardFen(corrupt)).toBeNull();
    expect(walkthroughBoardFen(corrupt)).toBe(corrupt.line.moves[0].fenAfter);
  });

  it('advances over the opponent move and stops at the next learner move', () => {
    const state = start('white');
    const correct = submitWalkthroughAttempt(state, 'e2e4');
    const advanced = advanceWalkthrough(correct);

    expect(advanced.phase).toBe('prompt');
    expect(advanced.index).toBe(2);
    expect(currentWalkthroughMove(advanced)?.san).toBe('Nf3');
    expect(advanced.attemptUci).toBeNull();
    expect(advanced.correct).toBeNull();
    expect(walkthroughBoardFen(advanced)).toBe(line.moves[2].fenBefore);
  });

  it('reveals without an attempt and counts it as a mistake', () => {
    const revealed = revealWalkthrough(start('black'));
    expect(revealed.phase).toBe('feedback');
    expect(revealed.revealed).toBe(true);
    expect(revealed.correct).toBe(false);
    expect(revealed.mistakes).toBe(1);
    expect(retryWalkthrough(revealed).phase).toBe('prompt');

    const advanced = advanceWalkthrough(revealed);
    expect(advanced.index).toBe(3);
    expect(currentWalkthroughMove(advanced)?.san).toBe('Nc6');
  });

  it('completes a line after the final learner move and skips trailing opponent moves', () => {
    let state = start('black');
    while (state.phase === 'prompt') {
      const move = currentWalkthroughMove(state);
      expect(move).toBeDefined();
      state = submitWalkthroughAttempt(state, move!.uci);
      expect(state.phase).toBe('feedback');
      state = advanceWalkthrough(state);
    }
    expect(state.phase).toBe('complete');
    expect(state.mistakes).toBe(0);
    expect(state.index).toBe(line.moves.length);
    expect(walkthroughBoardFen(state)).toBe(line.moves[line.moves.length - 1].fenAfter);
  });

  it('completes immediately when the learner has no moves', () => {
    const lineWithOnlyBlack: Line = {
      ...line,
      moves: line.moves.filter((move) => move.side === 'b'),
    };
    const state = createWalkthrough(lineWithOnlyBlack, 'white');
    expect(state.phase).toBe('complete');
    expect(state.index).toBe(lineWithOnlyBlack.moves.length);
  });

  it('ignores invalid transitions', () => {
    const prompt = start('white');
    expect(advanceWalkthrough(prompt)).toBe(prompt);
    expect(retryWalkthrough(prompt)).toBe(prompt);
    const feedback = submitWalkthroughAttempt(prompt, 'e2e4');
    expect(submitWalkthroughAttempt(feedback, 'e2e4')).toBe(feedback);
    expect(revealWalkthrough(feedback)).toBe(feedback);
  });

  it('steps back to the previous learner decision point', () => {
    const first = start('white');
    expect(canStepBackWalkthrough(first)).toBe(false);
    expect(stepBackWalkthrough(first)).toBe(first);

    const afterFirst = advanceWalkthrough(submitWalkthroughAttempt(first, 'e2e4'));
    expect(afterFirst.index).toBe(2);
    expect(canStepBackWalkthrough(afterFirst)).toBe(true);

    const rewind = stepBackWalkthrough(afterFirst);
    expect(rewind.index).toBe(0);
    expect(rewind.phase).toBe('prompt');
    expect(currentWalkthroughMove(rewind)?.san).toBe('e4');
    expect(canStepBackWalkthrough(rewind)).toBe(false);
  });

  it('keeps mistakes when rewinding and can rewind from completion', () => {
    let state = start('white');
    state = retryWalkthrough(submitWalkthroughAttempt(state, 'e2e3'));
    state = advanceWalkthrough(submitWalkthroughAttempt(state, 'e2e4'));
    expect(state.index).toBe(2);
    expect(state.mistakes).toBe(1);
    const back = stepBackWalkthrough(state);
    expect(back.index).toBe(0);
    expect(back.phase).toBe('prompt');
    expect(back.mistakes).toBe(1);

    let complete = start('black');
    while (complete.phase === 'prompt') {
      const move = currentWalkthroughMove(complete)!;
      complete = advanceWalkthrough(submitWalkthroughAttempt(complete, move.uci));
    }
    expect(complete.phase).toBe('complete');
    expect(canStepBackWalkthrough(complete)).toBe(true);
    const rewound = stepBackWalkthrough(complete);
    expect(rewound.phase).toBe('prompt');
    expect(currentWalkthroughMove(rewound)?.san).toBe('Nc6');
  });
});
