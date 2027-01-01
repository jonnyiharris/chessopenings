import type { ReviewCard } from '../data/types';
import type { WalkthroughProgress } from './progress-store';
import type { ScheduleCard } from './scheduler';

export const DEFAULT_REVIEW_LIMIT = 20;

/**
 * A card can enter spaced review only after its line has been completed as a
 * walkthrough. Cards that already have an SRS schedule (for example progress
 * created before this rule existed) remain available so existing schedules are
 * never silently dropped.
 */
export function isCardDue(
  card: ReviewCard,
  schedules: Record<string, ScheduleCard>,
  walkthroughs: Record<string, WalkthroughProgress>,
  now: Date,
): boolean {
  const schedule = schedules[card.id];
  if (!schedule) {
    return walkthroughs[card.lineId]?.completed === true;
  }
  return Date.parse(schedule.dueAt) <= now.getTime();
}

export function getDueCards(
  cards: ReviewCard[],
  schedules: Record<string, ScheduleCard>,
  walkthroughs: Record<string, WalkthroughProgress>,
  now: Date,
  openingId?: string | null,
): ReviewCard[] {
  return cards
    .filter(
      (card) =>
        (!openingId || card.openingId === openingId) &&
        isCardDue(card, schedules, walkthroughs, now),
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
