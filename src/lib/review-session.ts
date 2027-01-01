import type { ReviewCard } from '../data/types';

export type ReviewPhase = 'prompt' | 'feedback' | 'complete';

export interface ReviewSessionState {
  cards: ReviewCard[];
  index: number;
  phase: ReviewPhase;
  attemptUci: string | null;
  correct: boolean | null;
  revealed: boolean;
  reviewedCount: number;
  correctFirstCount: number;
}

export function normalizeUci(uci: string): string {
  return uci.trim().toLowerCase();
}

export function moveMatches(expectedUci: string, attemptedUci: string): boolean {
  return normalizeUci(expectedUci) === normalizeUci(attemptedUci);
}

export function createReviewSession(cards: ReviewCard[]): ReviewSessionState {
  return {
    cards,
    index: 0,
    phase: cards.length === 0 ? 'complete' : 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
    reviewedCount: 0,
    correctFirstCount: 0,
  };
}

export function currentReviewCard(state: ReviewSessionState): ReviewCard | undefined {
  return state.cards[state.index];
}

export function submitReviewAttempt(state: ReviewSessionState, attemptedUci: string): ReviewSessionState {
  if (state.phase !== 'prompt') return state;
  const card = currentReviewCard(state);
  if (!card) return state;
  return {
    ...state,
    phase: 'feedback',
    attemptUci: normalizeUci(attemptedUci),
    correct: moveMatches(card.uci, attemptedUci),
    revealed: false,
  };
}

export function revealReview(state: ReviewSessionState): ReviewSessionState {
  if (state.phase !== 'prompt') return state;
  return {
    ...state,
    phase: 'feedback',
    attemptUci: null,
    correct: false,
    revealed: true,
  };
}

/**
 * Finish the current card after the learner selects an SRS grade. The session
 * does not schedule reviews itself; callers update the scheduler first.
 */
export function advanceReview(state: ReviewSessionState): ReviewSessionState {
  if (state.phase === 'complete') return state;
  const card = currentReviewCard(state);
  if (!card) return { ...state, phase: 'complete' };

  const firstTryCorrect = state.correct === true && !state.revealed;
  const nextIndex = state.index + 1;
  const complete = nextIndex >= state.cards.length;

  return {
    ...state,
    index: nextIndex,
    phase: complete ? 'complete' : 'prompt',
    attemptUci: null,
    correct: null,
    revealed: false,
    reviewedCount: state.reviewedCount + 1,
    correctFirstCount: state.correctFirstCount + (firstTryCorrect ? 1 : 0),
  };
}
