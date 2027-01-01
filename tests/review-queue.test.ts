import { describe, expect, it } from 'vitest';
import { getDueCards, isCardDue, limitReviewQueue } from '../src/lib/review-queue';
import type { ScheduleCard } from '../src/lib/scheduler';
import type { WalkthroughProgress } from '../src/lib/progress-store';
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

function card(id: string, openingId: string): ReviewCard {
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
  };
}

function explored(...lineIds: string[]): Record<string, WalkthroughProgress> {
  return Object.fromEntries(
    lineIds.map((lineId) => [
      lineId,
      { completed: true, bestMistakes: 0, lastCompletedAt: '2027-01-01T00:00:00.000Z' },
    ]),
  );
}

const NOW = new Date('2027-01-01T12:00:00.000Z');

describe('review queue', () => {
  it('only unlocks new cards for completed lines, while preserving existing schedules', () => {
    const cards = [
      card('new-explored', 'one'),
      card('new-locked', 'two'),
      card('later', 'one'),
      card('legacy-due', 'two'),
      card('legacy-future', 'two'),
    ];
    const schedules = {
      later: schedule('2027-01-02T12:00:00.000Z'),
      'legacy-due': schedule('2027-01-01T11:59:00.000Z'),
      'legacy-future': schedule('2027-01-02T12:00:00.000Z'),
    };
    const walkthroughs = explored('one/line');

    expect(isCardDue(cards[0], schedules, walkthroughs, NOW)).toBe(true);
    expect(isCardDue(cards[1], schedules, walkthroughs, NOW)).toBe(false);
    expect(isCardDue(cards[2], schedules, walkthroughs, NOW)).toBe(false);
    expect(isCardDue(cards[3], schedules, walkthroughs, NOW)).toBe(true);
    expect(isCardDue(cards[4], schedules, walkthroughs, NOW)).toBe(false);
  });

  it('returns no cards for a fresh profile and unlocks a whole line once it is walked', () => {
    const cards = [card('a', 'one'), card('b', 'one'), card('c', 'two')];
    expect(getDueCards(cards, {}, {}, NOW)).toEqual([]);
    expect(getDueCards(cards, {}, explored('one/line'), NOW).map((item) => item.id)).toEqual(['a', 'b']);
  });

  it('orders due cards with new unlocked cards first, then by due date', () => {
    const cards = [card('new-b', 'one'), card('later', 'one'), card('due-last', 'one'), card('new-a', 'two')];
    const schedules = {
      'new-b': schedule('2027-01-01T13:00:00.000Z'),
      later: schedule('2027-02-01T00:00:00.000Z'),
      'due-last': schedule('2026-12-31T00:00:00.000Z'),
    };
    const walkthroughs = {
      ...explored('one/line'),
      ...explored('two/line'),
    };

    const due = getDueCards(cards, schedules, walkthroughs, NOW);
    expect(due.map((item) => item.id)).toEqual(['new-a', 'due-last']);
  });

  it('filters by opening and handles the empty case', () => {
    const cards = [card('a', 'one'), card('b', 'two'), card('c', 'one')];
    const walkthroughs = { ...explored('one/line'), ...explored('two/line') };
    expect(getDueCards(cards, {}, walkthroughs, NOW, 'one').map((item) => item.id)).toEqual(['a', 'c']);
    expect(
      getDueCards(
        cards,
        {
          a: schedule('2027-02-01T00:00:00.000Z'),
          b: schedule('2027-02-01T00:00:00.000Z'),
          c: schedule('2027-02-01T00:00:00.000Z'),
        },
        walkthroughs,
        NOW,
        'one',
      ),
    ).toEqual([]);
  });

  it('limits a session queue after sorting', () => {
    const cards = [card('a', 'one'), card('b', 'one'), card('c', 'one')];
    const due = getDueCards(cards, {}, explored('one/line'), NOW);
    expect(limitReviewQueue(due, 2).map((item) => item.id)).toEqual(['a', 'b']);
  });
});
