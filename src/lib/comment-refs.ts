import { Chess, type Square } from 'chess.js';

export const SQUARE_REF_PATTERN = /(?<![A-Za-z0-9])([a-h][1-8])(?![A-Za-z0-9])/g;

/** Find unique chess squares mentioned in prose, ignoring SAN tokens like Bxf6 or exd5. */
export function extractSquareRefs(text: string): string[] {
  const matches = text.match(SQUARE_REF_PATTERN) ?? [];
  return [...new Set(matches)];
}

/** Which side occupies a square in the given FEN, or null when it is empty/invalid. */
export function occupantSide(fen: string, square: string): 'white' | 'black' | null {
  if (!/^[a-h][1-8]$/.test(square)) return null;
  try {
    const piece = new Chess(fen).get(square as Square);
    if (!piece) return null;
    return piece.color === 'w' ? 'white' : 'black';
  } catch {
    return null;
  }
}
