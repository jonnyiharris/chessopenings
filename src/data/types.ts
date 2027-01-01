export type Color = 'white' | 'black';
export type Side = 'w' | 'b';

export interface WrongMove {
  uci: string;
  san: string;
  explanation: string;
}

export interface MoveRecord {
  ply: number;
  side: Side;
  san: string;
  uci: string;
  fenBefore: string;
  fenAfter: string;
  explanation: string;
  wrongMoves?: WrongMove[];
}

export interface Line {
  id: string;
  openingId: string;
  name: string;
  description: string;
  learnerColor: Color;
  source?: string;
  moves: MoveRecord[];
}

export interface Opening {
  id: string;
  name: string;
  description: string;
  lines: Line[];
}

export interface ReviewCard {
  id: string;
  openingId: string;
  lineId: string;
  lineName: string;
  ply: number;
  side: Side;
  san: string;
  uci: string;
  fenBefore: string;
  fenAfter: string;
  explanation: string;
  wrongMoves?: WrongMove[];
}

export interface OpeningData {
  openings: Opening[];
  cards: ReviewCard[];
}
