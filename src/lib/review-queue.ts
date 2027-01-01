import type { ReviewCard } from '../data/types';
import type { PlayedCard } from './progress-store';
import type { ScheduleCard } from './scheduler';

export const DEFAULT_REVIEW_LIMIT = 20;

/**
 * A card enters spaced review only once the learner has actually moved in that
 * position. Opening a line, reading it, or letting the opponent's moves play
 * themselves teaches nothing, so none of those queue a card.
 *
 * Cards that already have an SRS schedule stay available — progress created
 * before this rule existed must never be silently dropped.
 */
export function isCardDue(
  card: ReviewCard,
  schedules: Record<string, ScheduleCard>,
  played: Record<string, PlayedCard>,
  now: Date,
): boolean {
  const schedule = schedules[card.id];
  if (!schedule) {
    return played[card.id] !== undefined;
  }
  return Date.parse(schedule.dueAt) <= now.getTime();
}

export function getDueCards(
  cards: ReviewCard[],
  schedules: Record<string, ScheduleCard>,
  played: Record<string, PlayedCard>,
  now: Date,
  openingId?: string | null,
): ReviewCard[] {
  return cards
    .filter(
      (card) =>
        (!openingId || card.openingId === openingId) &&
        isCardDue(card, schedules, played, now),
    )
    .sort((a, b) => {
      const scheduleA = schedules[a.id];
      const scheduleB = schedules[b.id];
      if (!scheduleA && !scheduleB) return a.id.localeCompare(b.id);
      if (!scheduleA) return -1;
      if (!scheduleB) return 1;
      const dueDifference = Date.parse(scheduleA.dueAt) - Date.parse(scheduleB.dueAt);
      return dueDifference !== 0 ? dueDifference : a.id.localeCompare(b.id);
    });
}

export function limitReviewQueue(dueCards: ReviewCard[], limit = DEFAULT_REVIEW_LIMIT): ReviewCard[] {
  return dueCards.slice(0, limit);
}
