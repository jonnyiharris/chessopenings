import { describe, expect, it } from 'vitest';
import {
  BACKUP_KEY,
  STORAGE_KEY,
  clearProgress,
  emptyProgress,
  loadProgress,
  saveProgress,
  type ProgressState,
} from '../src/lib/progress-store';
import type { ScheduleCard } from '../src/lib/scheduler';

class MemoryStorage implements Storage {
  private values = new Map<string, string>();

  get length(): number {
    return this.values.size;
  }

  clear(): void {
    this.values.clear();
  }

  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  key(index: number): string | null {
    return [...this.values.keys()][index] ?? null;
  }

  removeItem(key: string): void {
    this.values.delete(key);
  }

  setItem(key: string, value: string): void {
    this.values.set(key, String(value));
  }
}

const schedule: ScheduleCard = {
  cardId: 'line#1',
  stability: 2,
  stabilityFast: 1.5,
  difficulty: 5,
  dueAt: '2027-01-03T00:00:00.000Z',
  lastReviewAt: '2027-01-01T00:00:00.000Z',
  state: 2,
  scheduleStatus: 'review',
  reps: 1,
  lapses: 0,
  scheduledDays: 2,
  learningStep: 0,
};

describe('progress store', () => {
  it('returns empty progress when storage has no saved value', () => {
    const storage = new MemoryStorage();
    const result = loadProgress(storage);
    expect(result.progress).toEqual(emptyProgress());
    expect(result.warning).toBeUndefined();
  });

  it('round-trips schedules, walkthrough completions and played positions', () => {
    const storage = new MemoryStorage();
    const progress: ProgressState = {
      version: 1,
      schedules: { 'line#1': schedule },
      walkthroughs: {
        'line': { completed: true, bestMistakes: 0, lastCompletedAt: '2027-01-01T02:00:00.000Z' },
      },
      played: {
        'line#1': {
          side: 'w',
          firstPlayedAt: '2027-01-01T01:00:00.000Z',
          lastPlayedAt: '2027-01-01T02:00:00.000Z',
        },
      },
    };
    saveProgress(progress, storage);
    const loaded = loadProgress(storage);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.progress).toEqual(progress);
  });

  it('accepts progress saved before `played` existed', () => {
    const storage = new MemoryStorage();
    // Shape written by the first release: no `played` key at all.
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({ version: 1, schedules: {}, walkthroughs: {} }),
    );
    const loaded = loadProgress(storage);
    expect(loaded.warning).toBeUndefined();
    expect(loaded.progress.played).toEqual({});
  });

  it('drops individual malformed played entries instead of failing the load', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        version: 1,
        schedules: {},
        walkthroughs: {},
        played: {
          'good#1': { side: 'w', firstPlayedAt: 'a', lastPlayedAt: 'b' },
          'bad#1': { side: 'sideways' },
          'bad#2': { side: 'b' },
        },
      }),
    );
    const loaded = loadProgress(storage);
    expect(Object.keys(loaded.progress.played)).toEqual(['good#1']);
  });

  it('backs up corrupt JSON and starts a fresh profile with a warning', () => {
    const storage = new MemoryStorage();
    storage.setItem(STORAGE_KEY, '{not valid json');
    const result = loadProgress(storage);
    expect(result.progress).toEqual(emptyProgress());
    expect(result.warning).toMatch(/could not be read/i);
    expect(storage.getItem(BACKUP_KEY)).toBe('{not valid json');
  });

  it('rejects structurally invalid saved progress', () => {
    const storage = new MemoryStorage();
    storage.setItem(
      STORAGE_KEY,
      JSON.stringify({ version: 1, schedules: { bad: { cardId: 'bad' } }, walkthroughs: {} }),
    );
    const result = loadProgress(storage);
    expect(result.progress).toEqual(emptyProgress());
    expect(result.warning).toBeDefined();
    expect(storage.getItem(BACKUP_KEY)).not.toBeNull();
  });

  it('preserves the backup key when the saved data is versioned differently', () => {
    const storage = new MemoryStorage();
    storage.setItem(STORAGE_KEY, JSON.stringify({ version: 99, schedules: {}, walkthroughs: {} }));
    const result = loadProgress(storage);
    expect(result.warning).toBeDefined();
    expect(result.progress.version).toBe(1);
  });

  it('clears saved progress on reset', () => {
    const storage = new MemoryStorage();
    storage.setItem(STORAGE_KEY, JSON.stringify(emptyProgress()));
    clearProgress(storage);
    expect(storage.getItem(STORAGE_KEY)).toBeNull();
  });
});
