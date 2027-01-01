import type { ScheduleCard } from './scheduler';

export interface WalkthroughProgress {
  completed: boolean;
  bestMistakes: number | null;
  lastCompletedAt: string | null;
}

export interface ProgressState {
  version: 1;
  schedules: Record<string, ScheduleCard>;
  walkthroughs: Record<string, WalkthroughProgress>;
}

export interface LoadProgressResult {
  progress: ProgressState;
  warning?: string;
}

export const STORAGE_KEY = 'chess-opening-trainer:v1';
export const BACKUP_KEY = `${STORAGE_KEY}:backup`;

export function emptyProgress(): ProgressState {
  return { version: 1, schedules: {}, walkthroughs: {} };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isScheduleCard(value: unknown): value is ScheduleCard {
  if (!isRecord(value)) return false;
  return (
    typeof value.cardId === 'string' &&
    typeof value.dueAt === 'string' &&
    !Number.isNaN(Date.parse(value.dueAt)) &&
    typeof value.state === 'number' &&
    typeof value.stability === 'number' &&
    typeof value.stabilityFast === 'number' &&
    typeof value.difficulty === 'number' &&
    typeof value.scheduleStatus === 'string' &&
    (value.lastReviewAt === null ||
      (typeof value.lastReviewAt === 'string' && !Number.isNaN(Date.parse(value.lastReviewAt)))) &&
    typeof value.reps === 'number' &&
    typeof value.lapses === 'number' &&
    typeof value.scheduledDays === 'number' &&
    typeof value.learningStep === 'number'
  );
}

function isWalkthroughProgress(value: unknown): value is WalkthroughProgress {
  if (!isRecord(value)) return false;
  return (
    typeof value.completed === 'boolean' &&
    (value.bestMistakes === null ||
      (typeof value.bestMistakes === 'number' && value.bestMistakes >= 0)) &&
    (value.lastCompletedAt === null || typeof value.lastCompletedAt === 'string')
  );
}

function isProgressState(value: unknown): value is ProgressState {
  if (!isRecord(value) || value.version !== 1) return false;
  if (!isRecord(value.schedules) || !isRecord(value.walkthroughs)) return false;

  for (const card of Object.values(value.schedules)) {
    if (!isScheduleCard(card)) return false;
  }
  for (const walkthrough of Object.values(value.walkthroughs)) {
    if (!isWalkthroughProgress(walkthrough)) return false;
  }
  return true;
}

export function loadProgress(storage: Storage): LoadProgressResult {
  let raw: string | null;
  try {
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return {
      progress: emptyProgress(),
      warning: 'Browser storage is unavailable, so progress cannot be saved in this session.',
    };
  }

  if (!raw) return { progress: emptyProgress() };

  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isProgressState(parsed)) {
      throw new Error('Stored progress has an unexpected shape.');
    }
    return { progress: parsed };
  } catch {
    try {
      storage.setItem(BACKUP_KEY, raw);
    } catch {
      // A storage backend that cannot write cannot back up the original value.
    }
    return {
      progress: emptyProgress(),
      warning:
        'Saved progress could not be read. Its original value was backed up where possible, and a fresh profile was started.',
    };
  }
}

export function saveProgress(progress: ProgressState, storage: Storage): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(progress));
}

export function clearProgress(storage: Storage): void {
  storage.removeItem(STORAGE_KEY);
}
