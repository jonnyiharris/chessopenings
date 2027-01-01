import { describe, expect, it } from 'vitest';
import { getDueCards, isCardDue, limitReviewQueue } from '../src/lib/review-queue';
import type { ScheduleCard } from '../src/lib/scheduler';
import type { PlayedCard } from '../src/lib/progress-store';
import type { ReviewCard } from '../src/data/types';

function schedule(dueAt: string): ScheduleCard {
  return {
    cardId: 'test',
    stability: 1,
    stabilityFast: 1,
    difficulty: 5,
    dueAt,
    lastReviewAt: null,
    state: 2,
    scheduleStatus: 'review',
    reps: 1,
    lapses: 0,
    scheduledDays: 1,
    learningStep: 0,
  };
}

function card(id: string, openingId: string, overrides: Partial<ReviewCard> = {}): ReviewCard {
  return {
    id,
    openingId,
    lineId: `${openingId}/line`,
    lineName: 'Test line',
    ply: 1,
    side: 'w',
    san: 'e4',
    uci: 'e2e4',
    fenBefore: 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1',
    fenAfter: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
    explanation: 'A test explanation long enough to be realistic.',
    ...overrides,
  };
}

/** Positions the learner has actually moved in. */
function played(...cardIds: string[]): Record<string, PlayedCard> {
  return Object.fromEntries(
    cardIds.map((cardId) => [
      cardId,
      { side: 'w' as const, firstPlayedAt: '2027-01-01T00:00:00.000Z', lastPlayedAt: '2027-01-01T00:00:00.000Z' },
    ]),
  );
}

const NOW = new Date('2027-01-01T12:00:00.000Z');

describe('review queue', () => {
  it('unlocks only positions that were actually played', () => {
    const cards = [card('played-one', 'one'), card('never-played', 'one')];
    expect(isCardDue(cards[0], {}, played('played-one'), NOW)).toBe(true);
    expect(isCardDue(cards[1], {}, played('played-one'), NOW)).toBe(false);
  });

  it('stays empty for a fresh profile, even after a line is walked', () => {
    const cards = [card('a', 'one'), card('b', 'one')];
    // No `played` entries: walking the line is not enough by itself.
    expect(getDueCards(cards, {}, {}, NOW)).toEqual([]);
  });

  it('unlocks a position as soon as it is played, without waiting for the line', () => {
    const cards = [card('a#1', 'one'), card('a#3', 'one'), card('a#5', 'one')];
    const due = getDueCards(cards, {}, played('a#1'), NOW);
    expect(due.map((item) => item.id)).toEqual(['a#1']);
  });

  it('does not queue the opponent\'s moves when only one colour was played', () => {
    const cards = [
      card('line#1', 'one', { side: 'w' }),
      card('line#2', 'one', { side: 'b' }),
      card('line#3', 'one', { side: 'w' }),
    ];
    // The learner only moved for White.
    const due = getDueCards(cards, {}, played('line#1', 'line#3'), NOW);
    expect(due.map((item) => item.id)).toEqual(['line#1', 'line#3']);
    expect(due.some((item) => item.side === 'b')).toBe(false);
  });

  it('queues Black cards only when Black was the side played', () => {
    const cards = [card('line#2', 'one', { side: 'b' })];
    const due = getDueCards(cards, {}, { 'line#2': { side: 'b', firstPlayedAt: 'x', lastPlayedAt: 'y' } }, NOW);
    expect(due.map((item) => item.id)).toEqual(['line#2']);
  });

  it('preserves existing schedules, due or not, regardless of the played set', () => {
    const cards = [card('legacy-due', 'two'), card('legacy-future', 'two')];
    const schedules = {
      'legacy-due': schedule('2027-01-01T11:59:00.000Z'),
      'legacy-future': schedule('2027-01-02T12:00:00.000Z'),
    };
    // Nothing in `played`: pre-existing schedules must not be dropped.
    expect(isCardDue(cards[0], schedules, {}, NOW)).toBe(true);
    expect(isCardDue(cards[1], schedules, {}, NOW)).toBe(false);
  });

  it('sorts unseen cards first, then by due date', () => {
    const cards = [card('new-b', 'one'), card('later', 'one'), card('due-last', 'one'), card('new-a', 'two')];
    const schedules = {
      'new-b': schedule('2027-01-01T13:00:00.000Z'),
      later: schedule('2027-02-01T00:00:00.000Z'),
      'due-last': schedule('2026-12-31T00:00:00.000Z'),
    };
    const due = getDueCards(cards, schedules, played('new-a'), NOW);
    // new-a is unseen and due now; due-last is an old schedule that has come due.
    expect(due.map((item) => item.id)).toEqual(['new-a', 'due-last']);
  });

  it('filters by opening and handles the empty case', () => {
    const cards = [card('a', 'one'), card('b', 'two'), card('c', 'one')];
    expect(getDueCards(cards, {}, played('a', 'b', 'c'), NOW, 'one').map((item) => item.id)).toEqual(['a', 'c']);
    expect(
      getDueCards(
        cards,
        {
          a: schedule('2027-02-01T00:00:00.000Z'),
          b: schedule('2027-02-01T00:00:00.000Z'),
          c: schedule('2027-02-01T00:00:00.000Z'),
        },
        played('a', 'b', 'c'),
        NOW,
        'one',
      ),
    ).toEqual([]);
  });

  it('limits a session queue after sorting', () => {
    const cards = [card('a', 'one'), card('b', 'one'), card('c', 'one')];
    const due = getDueCards(cards, {}, played('a', 'b', 'c'), NOW);
    expect(limitReviewQueue(due, 2).map((item) => item.id)).toEqual(['a', 'b']);
  });
});
