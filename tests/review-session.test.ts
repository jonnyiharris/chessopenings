import { describe, expect, it } from 'vitest';
import {
  advanceReview,
  createReviewSession,
  currentReviewCard,
  moveMatches,
  revealReview,
  submitReviewAttempt,
} from '../src/lib/review-session';
import type { ReviewCard } from '../src/data/types';

const cardA: ReviewCard = {
  id: 'a#1',
  openingId: 'a',
  lineId: 'a/line',
  lineName: 'Line A',
  ply: 1,
  side: 'w',
  san: 'e4',
  uci: 'e2e4',
  fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
  fenAfter: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
  explanation: 'A first explanation that is long enough.',
};

const cardB: ReviewCard = {
  ...cardA,
  id: 'a#2',
  ply: 2,
  side: 'b',
  san: 'e5',
  uci: 'e7e5',
  explanation: 'A second explanation that is long enough.',
};

describe('review session state machine', () => {
  it('compares legal moves case-insensitively', () => {
    expect(moveMatches('e2e4', ' E2E4 ')).toBe(true);
    expect(moveMatches('e2e4', 'e2e3')).toBe(false);
  });

  it('records a correct attempt without changing stats until graded', () => {
    const session = createReviewSession([cardA, cardB]);
    const attempted = submitReviewAttempt(session, 'E2E4');

    expect(attempted.phase).toBe('feedback');
    expect(attempted.correct).toBe(true);
    expect(attempted.reviewedCount).toBe(0);
    expect(attempted.correctFirstCount).toBe(0);
    expect(session.phase).toBe('prompt');
  });

  it('records wrong and revealed attempts as first-try misses after grading', () => {
    const wrong = submitReviewAttempt(createReviewSession([cardA]), 'e2e3');
    expect(wrong.correct).toBe(false);
    const gradedWrong = advanceReview(wrong);
    expect(gradedWrong.phase).toBe('complete');
    expect(gradedWrong.reviewedCount).toBe(1);
    expect(gradedWrong.correctFirstCount).toBe(0);

    const revealed = revealReview(createReviewSession([cardA]));
    expect(revealed.revealed).toBe(true);
    expect(revealed.correct).toBe(false);
    expect(advanceReview(revealed).correctFirstCount).toBe(0);
  });

  it('advances to the next card and completes after the last grade', () => {
    const first = submitReviewAttempt(createReviewSession([cardA, cardB]), 'e2e4');
    const afterFirst = advanceReview(first);
    expect(afterFirst.phase).toBe('prompt');
    expect(afterFirst.index).toBe(1);
    expect(afterFirst.reviewedCount).toBe(1);
    expect(afterFirst.correctFirstCount).toBe(1);
    expect(currentReviewCard(afterFirst)?.id).toBe('a#2');

    const second = submitReviewAttempt(afterFirst, 'e7e5');
    const afterSecond = advanceReview(second);
    expect(afterSecond.phase).toBe('complete');
    expect(afterSecond.reviewedCount).toBe(2);
    expect(afterSecond.correctFirstCount).toBe(2);
    expect(currentReviewCard(afterSecond)).toBeUndefined();
  });

  it('starts complete for an empty queue', () => {
    expect(createReviewSession([]).phase).toBe('complete');
  });

  it('ignores attempts and grades after completion', () => {
    const complete = advanceReview(submitReviewAttempt(createReviewSession([cardA]), 'e2e4'));
    expect(submitReviewAttempt(complete, 'e2e4')).toBe(complete);
    expect(advanceReview(complete)).toBe(complete);
  });
});
