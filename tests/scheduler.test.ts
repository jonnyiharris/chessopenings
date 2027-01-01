import { describe, expect, it } from 'vitest';
import { newScheduleCard, reviewSchedule } from '../src/lib/scheduler';

const NOW = new Date('2027-01-01T00:00:00.000Z');

describe('scheduler adapter', () => {
  it('initializes a browser-serializable new card', async () => {
    const card = await newScheduleCard('italian-game/giuoco-piano#1', NOW);

    expect(card.cardId).toBe('italian-game/giuoco-piano#1');
    expect(card.reps).toBe(0);
    expect(card.state).toBe(0);
    expect(typeof card.dueAt).toBe('string');
    expect(Date.parse(card.dueAt)).toBe(NOW.getTime());
    expect(card.lastReviewAt).toBeNull();
    expect(JSON.parse(JSON.stringify(card))).toEqual(card);
  });

  it('moves a card into the future after a successful grade', async () => {
    const initial = await newScheduleCard('card-1', NOW);
    const reviewed = await reviewSchedule(initial, 'good', NOW);

    expect(reviewed.cardId).toBe('card-1');
    expect(reviewed.reps).toBe(1);
    expect(reviewed.stability).toBeGreaterThan(0);
    expect(reviewed.lastReviewAt).toBe(NOW.toISOString());
    expect(Date.parse(reviewed.dueAt)).toBeGreaterThan(NOW.getTime());
    expect(JSON.parse(JSON.stringify(reviewed))).toEqual(reviewed);
  });

  it('accepts every grade and honors the requested interval ordering', async () => {
    const initial = await newScheduleCard('card-2', NOW);
    const again = await reviewSchedule(initial, 'again', NOW);
    const hard = await reviewSchedule(initial, 'hard', NOW);
    const good = await reviewSchedule(initial, 'good', NOW);
    const easy = await reviewSchedule(initial, 'easy', NOW);

    for (const card of [again, hard, good, easy]) {
      expect(card.cardId).toBe('card-2');
      expect(card.reps).toBe(1);
      expect(Date.parse(card.dueAt)).toBeGreaterThanOrEqual(NOW.getTime());
    }
    expect(Date.parse(easy.dueAt)).toBeGreaterThan(Date.parse(good.dueAt));
    expect(Date.parse(good.dueAt)).toBeGreaterThan(Date.parse(hard.dueAt));
  });

  it('preserves the card id across repeated reviews', async () => {
    const initial = await newScheduleCard('card-3', NOW);
    const first = await reviewSchedule(initial, 'good', NOW);
    const later = new Date(Date.parse(first.dueAt) + 60_000);
    const second = await reviewSchedule(first, 'good', later);
    expect(second.cardId).toBe('card-3');
    expect(second.reps).toBe(2);
    expect(Date.parse(second.dueAt)).toBeGreaterThan(Date.parse(first.dueAt));
  });
});
