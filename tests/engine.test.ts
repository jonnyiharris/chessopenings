import { describe, expect, it } from 'vitest';
import { formatScore, scoreToBarValue, type EngineScore } from '../src/lib/engine';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

describe('scoreToBarValue', () => {
  it('centres an equal position', () => {
    expect(scoreToBarValue({ cp: 0, mate: null, depth: 10 })).toBeCloseTo(0, 5);
  });

  it('is symmetric for equal-but-opposite scores', () => {
    const white = scoreToBarValue({ cp: 150, mate: null, depth: 10 });
    const black = scoreToBarValue({ cp: -150, mate: null, depth: 10 });
    expect(white).toBeCloseTo(-black, 6);
    expect(white).toBeGreaterThan(0);
  });

  it('grows with a bigger advantage but stays within the bar range', () => {
    const small = scoreToBarValue({ cp: 50, mate: null, depth: 10 });
    const big = scoreToBarValue({ cp: 800, mate: null, depth: 10 });
    expect(big).toBeGreaterThan(small);
    expect(big).toBeLessThanOrEqual(6);
    expect(scoreToBarValue({ cp: -5000, mate: null, depth: 10 })).toBeGreaterThanOrEqual(-6);
  });

  it('pushes mates toward the winning end', () => {
    const mateIn1 = scoreToBarValue({ cp: 0, mate: 1, depth: 10 });
    const mateIn6 = scoreToBarValue({ cp: 0, mate: 6, depth: 10 });
    expect(mateIn1).toBeGreaterThan(mateIn6);
    expect(mateIn1).toBeLessThanOrEqual(6);
    // A mate against White is strongly negative, and still inside the range.
    const mateAgainst = scoreToBarValue({ cp: 0, mate: -2, depth: 10 });
    expect(mateAgainst).toBeLessThan(-5);
    expect(mateAgainst).toBeGreaterThanOrEqual(-6);
  });
});

describe('formatScore', () => {
  it('shows pawns from the side the score favours', () => {
    expect(formatScore({ cp: 41, mate: null, depth: 10 })).toBe('+0.41');
    expect(formatScore({ cp: -180, mate: null, depth: 10 })).toBe('−1.80');
  });

  it('treats a level position as 0.00', () => {
    expect(formatScore({ cp: 0, mate: null, depth: 10 })).toBe('0.00');
    expect(formatScore({ cp: 3, mate: null, depth: 10 })).toBe('0.00');
  });

  it('labels mates without a sign', () => {
    expect(formatScore({ cp: 0, mate: 3, depth: 10 })).toBe('M3');
    expect(formatScore({ cp: 0, mate: -2, depth: 10 })).toBe('M2');
  });
});

describe('board FEN sanity for the eval bar', () => {
  it('uses the side-to-move field that the sign conversion relies on', () => {
    expect(START.split(' ')[1]).toBe('w');
    const afterE4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';
    expect(afterE4.split(' ')[1]).toBe('b');
  });

  it('accepts every score shape the bar paints', () => {
    const shapes: EngineScore[] = [
      { cp: 0, mate: null, depth: 0 },
      { cp: 1200, mate: null, depth: 14 },
      { cp: 0, mate: 1, depth: 14 },
    ];
    for (const shape of shapes) {
      expect(Number.isFinite(scoreToBarValue(shape))).toBe(true);
      expect(formatScore(shape)).toMatch(/^(#|M\d+|[+−]\d\.\d\d|0\.00)$/);
    }
  });
});
