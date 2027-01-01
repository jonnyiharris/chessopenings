import { describe, expect, it } from 'vitest';
import { extractSquareRefs, occupantSide } from '../src/lib/comment-refs';

describe('comment square references', () => {
  it('extracts unique squares from prose without treating SAN moves as squares', () => {
    expect(
      extractSquareRefs(
        'Pins the f6 knight to the queen on d8 along g5-f6-e7-d8; threatens Bxf6 and Qd8, then ...e5 and c4.',
      ),
    ).toEqual(['f6', 'd8', 'g5', 'e7', 'e5', 'c4']);
    expect(extractSquareRefs('No square references here.')).toEqual([]);
  });

  it('identifies which colour occupies a square in a position', () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2';
    expect(occupantSide(fen, 'e4')).toBe('white');
    expect(occupantSide(fen, 'f3')).toBe('white');
    expect(occupantSide(fen, 'e5')).toBe('black');
    expect(occupantSide(fen, 'f8')).toBe('black');
    expect(occupantSide(fen, 'd4')).toBeNull();
    expect(occupantSide(fen, 'z9')).toBeNull();
  });
});
