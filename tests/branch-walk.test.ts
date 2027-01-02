import { describe, expect, it } from 'vitest';
import { buildBranchTree, makeRng, nodeAt, optionsAt } from '../src/lib/branch-walk';
import {
  advanceWalkthrough,
  createBranchWalk,
  createWalkthrough,
  currentWalkthroughMove,
  learnerMoveCounts,
  previousWalkthroughMove,
  stepBackWalkthrough,
  submitWalkthroughAttempt,
} from '../src/lib/walkthrough-session';
import type { Line, MoveRecord } from '../src/data/types';

const fen = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

function mv(ply: number, side: 'w' | 'b', san: string, uci: string): MoveRecord {
  return { ply, side, san, uci, fenBefore: fen, fenAfter: fen, explanation: `${san} note` };
}

/** Two lines sharing 1.e4 e5 2.Nf3 Nc6, then splitting on White's third move. */
function splitOnLearnerMove(): Line[] {
  return [
    {
      id: 'a/bc4', openingId: 'a', name: 'Bc4 line', description: '', learnerColor: 'white',
      moves: [mv(1, 'w', 'e4', 'e2e4'), mv(2, 'b', 'e5', 'e7e5'), mv(3, 'w', 'Nf3', 'g1f3'),
              mv(4, 'b', 'Nc6', 'b8c6'), mv(5, 'w', 'Bc4', 'f1c4')],
    },
    {
      id: 'a/bb5', openingId: 'a', name: 'Bb5 line', description: '', learnerColor: 'white',
      moves: [mv(1, 'w', 'e4', 'e2e4'), mv(2, 'b', 'e5', 'e7e5'), mv(3, 'w', 'Nf3', 'g1f3'),
              mv(4, 'b', 'Nc6', 'b8c6'), mv(5, 'w', 'Bb5', 'f1b5')],
    },
  ];
}

/** Two lines splitting on Black's first reply, which is the opponent's choice. */
function splitOnOpponentMove(): Line[] {
  return [
    {
      id: 'a/open', openingId: 'a', name: 'Open', description: '', learnerColor: 'white',
      moves: [mv(1, 'w', 'e4', 'e2e4'), mv(2, 'b', 'e5', 'e7e5'), mv(3, 'w', 'Nf3', 'g1f3')],
    },
    {
      id: 'a/sicilian', openingId: 'a', name: 'Sicilian', description: '', learnerColor: 'white',
      moves: [mv(1, 'w', 'e4', 'e2e4'), mv(2, 'b', 'c5', 'c7c5'), mv(3, 'w', 'Nf3', 'g1f3')],
    },
  ];
}

/** Play a move as the learner and advance, returning the new state. */
function play(state: ReturnType<typeof createBranchWalk>, uci: string) {
  return advanceWalkthrough(submitWalkthroughAttempt(state, uci));
}

describe('buildBranchTree', () => {
  it('merges the trunk the lines share', () => {
    const root = buildBranchTree(splitOnLearnerMove());
    expect(root.options.size).toBe(1);

    const afterTrunk = nodeAt(root, [
      mv(1, 'w', 'e4', 'e2e4'),
      mv(2, 'b', 'e5', 'e7e5'),
      mv(3, 'w', 'Nf3', 'g1f3'),
      mv(4, 'b', 'Nc6', 'b8c6'),
    ]);
    expect(afterTrunk).not.toBeNull();
    expect(optionsAt(afterTrunk!).map((edge) => edge.san).sort()).toEqual(['Bb5', 'Bc4']);
  });

  it('records which lines pass through a node', () => {
    const root = buildBranchTree(splitOnLearnerMove());
    expect([...root.lineIds].sort()).toEqual(['a/bb5', 'a/bc4']);
  });

  it('reports no options at a leaf', () => {
    const root = buildBranchTree([splitOnLearnerMove()[0]]);
    const leaf = nodeAt(root, [
      mv(1, 'w', 'e4', 'e2e4'),
      mv(2, 'b', 'e5', 'e7e5'),
      mv(3, 'w', 'Nf3', 'g1f3'),
      mv(4, 'b', 'Nc6', 'b8c6'),
      mv(5, 'w', 'Bc4', 'f1c4'),
    ]);
    expect(leaf?.options.size).toBe(0);
  });
});

describe('branch walk', () => {
  it('prompts the learner first and accepts either move at a split', () => {
    const state = createBranchWalk(splitOnLearnerMove(), 'white', 7);
    expect(currentWalkthroughMove(state)?.san).toBe('e4');

    const afterTwo = play(play(state, 'e2e4'), 'g1f3');
    // Now at the split: Bc4 is shown, Bb5 is the sibling.
    expect(currentWalkthroughMove(afterTwo)?.san).toBe('Bc4');

    const sibling = submitWalkthroughAttempt(afterTwo, 'f1b5');
    expect(sibling.correct).toBe(true);
    const walked = advanceWalkthrough(sibling);
    expect(walked.line.moves.some((move) => move.san === 'Bb5')).toBe(true);
    expect(walked.line.moves.some((move) => move.san === 'Bc4')).toBe(false);
  });

  it('rejects a move that is not in the repertoire at all', () => {
    const state = createBranchWalk(splitOnLearnerMove(), 'white', 7);
    const wrong = submitWalkthroughAttempt(state, 'd2d4');
    expect(wrong.correct).toBe(false);
    expect(wrong.mistakes).toBe(1);
  });

  it('lets the opponent pick at random from its own split', () => {
    // The opponent's reply is resolved once the learner has moved.
    const a = play(createBranchWalk(splitOnOpponentMove(), 'white', 11), 'e2e4');
    const b = play(createBranchWalk(splitOnOpponentMove(), 'white', 11), 'e2e4');
    const replyA = a.line.moves[1];
    const replyB = b.line.moves[1];
    // Seeded, so identical seeds replay identically...
    expect(replyA.san).toBe(replyB.san);
    // ...and the choice is always one of the repertoire's replies.
    expect(['e5', 'c5']).toContain(replyA.san);
  });

  it('reaches completion at the end of a branch', () => {
    const state = createBranchWalk([splitOnLearnerMove()[0]], 'white', 3);
    const done = play(play(state, 'e2e4'), 'g1f3');
    const finished = advanceWalkthrough(submitWalkthroughAttempt(done, 'f1c4'));
    expect(finished.phase).toBe('complete');
  });

  it('steps back to the previous decision without leaving stale moves', () => {
    const state = createBranchWalk(splitOnLearnerMove(), 'white', 5);
    const atSplit = play(play(state, 'e2e4'), 'g1f3');
    const stepped = stepBackWalkthrough(atSplit);
    expect(stepped.index).toBeLessThan(atSplit.index);
    expect(currentWalkthroughMove(stepped)?.san).toBe('Nf3');
    // The opponent's forced reply must still follow it.
    expect(stepped.line.moves.length).toBeGreaterThan(stepped.index);
  });

  it('does not report a fixed total for a branch walk', () => {
    const state = createBranchWalk(splitOnLearnerMove(), 'white', 5);
    const counts = learnerMoveCounts(state);
    expect(counts.total).toBe(counts.found);
  });

  it('produces the same walk twice from the same seed', () => {
    const one = play(createBranchWalk(splitOnOpponentMove(), 'white', 42), 'e2e4');
    const two = play(createBranchWalk(splitOnOpponentMove(), 'white', 42), 'e2e4');
    expect(one.line.moves.map((m) => m.san)).toEqual(two.line.moves.map((m) => m.san));
  });
});

describe('previousWalkthroughMove', () => {
  it('reports the opponent reply, which the board marks while the learner is on the clock', () => {
    const state = play(createBranchWalk(splitOnOpponentMove(), 'white', 11), 'e2e4');
    const previous = previousWalkthroughMove(state);
    expect(previous).toBeDefined();
    expect(previous?.side).toBe('b');
    expect(['e5', 'c5']).toContain(previous?.san);
  });

  it('has nothing to mark before the first move', () => {
    expect(previousWalkthroughMove(createBranchWalk(splitOnOpponentMove(), 'white', 11))).toBeUndefined();
  });

  it('also reports the reply in a single-line walkthrough', () => {
    const single = createWalkthrough(splitOnLearnerMove()[0], 'white');
    const afterE4 = advanceWalkthrough(submitWalkthroughAttempt(single, 'e2e4'));
    expect(previousWalkthroughMove(afterE4)?.san).toBe('e5');
  });
});

describe('makeRng', () => {
  it('is deterministic and stays in range', () => {
    const a = makeRng(99);
    const b = makeRng(99);
    for (let i = 0; i < 20; i += 1) {
      const value = a();
      expect(value).toBe(b());
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});
