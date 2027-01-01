import { DefaultScheduler, Rating } from 'ts-fsrs';

export type Grade = 'again' | 'hard' | 'good' | 'easy';

/**
 * Browser-safe schedule card: dates are ISO strings so progress survives JSON
 * serialization in localStorage, independent of ts-fsrs's Date-valued types.
 */
export interface ScheduleCard {
  cardId: string;
  stability: number;
  stabilityFast: number;
  difficulty: number;
  dueAt: string;
  lastReviewAt: string | null;
  state: number;
  scheduleStatus: string;
  reps: number;
  lapses: number;
  scheduledDays: number;
  learningStep: number;
}

interface RawSchedulerCard {
  cardId: string | number;
  stability: number;
  stabilityFast?: number;
  difficulty: number;
  dueAt: Date | string;
  lastReviewAt: Date | string | null;
  state: number;
  scheduleStatus: string;
  reps: number;
  lapses: number;
  scheduledDays: number;
  learningStep: number;
}

type Scheduler = Awaited<ReturnType<typeof DefaultScheduler>>;

const GRADE_TO_RATING = {
  again: Rating.Again,
  hard: Rating.Hard,
  good: Rating.Good,
  easy: Rating.Easy,
} as const;

let schedulerPromise: Promise<Scheduler> | null = null;

export function getScheduler(): Promise<Scheduler> {
  if (!schedulerPromise) {
    schedulerPromise = DefaultScheduler({
      desiredRetention: 0.9,
      enableFuzz: false,
      learningSteps: ['1m', '10m'],
      relearningSteps: ['10m'],
      maximumInterval: 36500,
    });
  }
  return schedulerPromise;
}

function toDate(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value);
}

function fromRawSchedulerCard(card: RawSchedulerCard): ScheduleCard {
  const dueAt = toDate(card.dueAt);
  const lastReviewAt = card.lastReviewAt == null ? null : toDate(card.lastReviewAt);
  return {
    cardId: String(card.cardId),
    stability: card.stability,
    stabilityFast: card.stabilityFast ?? card.stability,
    difficulty: card.difficulty,
    dueAt: dueAt.toISOString(),
    lastReviewAt: lastReviewAt ? lastReviewAt.toISOString() : null,
    state: card.state,
    scheduleStatus: card.scheduleStatus,
    reps: card.reps,
    lapses: card.lapses,
    scheduledDays: card.scheduledDays,
    learningStep: card.learningStep,
  };
}

function toRawSchedulerCard(card: ScheduleCard): RawSchedulerCard {
  return {
    ...card,
    dueAt: new Date(card.dueAt),
    lastReviewAt: card.lastReviewAt ? new Date(card.lastReviewAt) : null,
  };
}

export async function newScheduleCard(cardId: string, now: Date): Promise<ScheduleCard> {
  const scheduler = await getScheduler();
  const card = scheduler.newCard({ now }) as unknown as RawSchedulerCard;
  return fromRawSchedulerCard({ ...card, cardId });
}

export async function reviewSchedule(
  card: ScheduleCard,
  grade: Grade,
  now: Date,
): Promise<ScheduleCard> {
  const scheduler = await getScheduler();
  const result = scheduler.review({
    card: toRawSchedulerCard(card) as never,
    grade: GRADE_TO_RATING[grade] as never,
    now,
  } as never) as unknown as { card: RawSchedulerCard };
  return fromRawSchedulerCard(result.card);
}
