import { describe, expect, it } from 'vitest';
import { Chess } from 'chess.js';
import { convertPgnLine, loadCatalog, parsePgn, splitMoveComment } from '../scripts/build-openings.mjs';
import generated from '../src/data/openings.generated.json';
import type { OpeningData } from '../src/data/types';

const data = generated as unknown as OpeningData;

describe('opening PGN pipeline', () => {
  it('associates curly-brace comments with the move immediately before them', () => {
    const { headers, tokens } = parsePgn(
      '[Line "Test Line"]\n[LearnerColor "black"]\n1. e4 {King pawn.} e5 {Symmetric.} 2. Nf3 {Develops.}',
    );
    expect((headers as Record<string, string>).Line).toBe('Test Line');
    expect(tokens).toEqual([
      { san: 'e4', comment: 'King pawn.' },
      { san: 'e5', comment: 'Symmetric.' },
      { san: 'Nf3', comment: 'Develops.' },
    ]);
  });

  it('builds legal line moves and review cards with attached explanations', () => {
    expect(data.openings.length).toBeGreaterThanOrEqual(2);
    const italian = data.openings.find((opening) => opening.id === 'italian-game');
    expect(italian?.lines.length).toBeGreaterThanOrEqual(2);

    for (const opening of data.openings) {
      for (const line of opening.lines) {
        expect(line.moves.length).toBeGreaterThanOrEqual(2);
        const chess = new Chess();

        for (const move of line.moves) {
          expect(move.explanation.length).toBeGreaterThan(10);
          expect(move.fenBefore).toBe(chess.fen());
          const played = chess.move(move.san);
          expect(move.uci).toBe(`${played.from}${played.to}${played.promotion ?? ''}`);
          expect(move.fenAfter).toBe(chess.fen());
          expect(move.side).toBe(move.fenBefore.split(' ')[1]);
        }
      }
    }

    expect(data.cards).toHaveLength(
      data.openings.reduce(
        (count, opening) =>
          count + opening.lines.reduce((lineCount, line) => lineCount + line.moves.length, 0),
        0,
      ),
    );

    for (const card of data.cards) {
      const line = data.openings
        .flatMap((opening) => opening.lines)
        .find((candidate) => candidate.id === card.lineId);
      expect(line).toBeDefined();
      const move = line?.moves.find((candidate) => candidate.ply === card.ply);
      expect(move).toBeDefined();
      expect(card.san).toBe(move?.san);
      expect(card.uci).toBe(move?.uci);
      expect(card.explanation).toBe(move?.explanation);
      expect(card.wrongMoves).toEqual(move?.wrongMoves);
      expect(card.id).toBe(`${card.lineId}#${card.ply}`);
    }
  });

  it('parses common wrong-move notes and validates them', () => {
    const parsed = splitMoveComment(
      'Claims the centre. | Wrong e2e3: e3 blocks the c1 bishop. | Mistake g1f3: Nf3 allows ...Bg4.',
    );
    expect(parsed.explanation).toBe('Claims the centre.');
    expect(parsed.wrongNotes).toEqual([
      { move: 'e2e3', explanation: 'e3 blocks the c1 bishop.' },
      { move: 'g1f3', explanation: 'Nf3 allows ...Bg4.' },
    ]);

    const converted = convertPgnLine(
      '1. e4 {Claims the centre. | Wrong e2e3: e3 blocks the c1 bishop. | Wrong g1f3: Nf3 allows ...Bg4.} e5 {ok}',
      { lineId: 'wrong-test', openingId: 'test' },
    );
    expect(converted.moves[0].explanation).toBe('Claims the centre.');
    expect(converted.moves[0].wrongMoves).toEqual([
      { uci: 'e2e3', san: 'e3', explanation: 'e3 blocks the c1 bishop.' },
      { uci: 'g1f3', san: 'Nf3', explanation: 'Nf3 allows ...Bg4.' },
    ]);

    expect(() => splitMoveComment('Claims the centre. | Oops e2e3: bad format.')).toThrow(
      /Malformed wrong-move note/,
    );
    expect(() =>
      convertPgnLine('1. e4 {ok | Wrong e2e5: not a legal move.} e5 {ok}', {
        lineId: 'illegal-wrong',
        openingId: 'test',
      }),
    ).toThrow(/Illegal wrong move/);
    expect(() =>
      convertPgnLine('1. e4 {ok | Wrong e2e4: same as the correct move.} e5 {ok}', {
        lineId: 'duplicate-wrong',
        openingId: 'test',
      }),
    ).toThrow(/matches the correct move/);
    expect(() =>
      convertPgnLine('1. e4 {ok | Wrong e2e3: first. | Wrong e2e3: again.} e5 {ok}', {
        lineId: 'repeated-wrong',
        openingId: 'test',
      }),
    ).toThrow(/Duplicate wrong move/);
  });

  it('rejects illegal moves, missing explanations, short lines, and variations', () => {
    expect(() =>
      convertPgnLine('1. e4 {ok} e5 {ok} 2. Qa5 {bad}', {
        lineId: 'bad-line',
        openingId: 'test',
      }),
    ).toThrow(/Illegal move/);

    expect(() =>
      convertPgnLine('1. e4 e5 {ok}', { lineId: 'missing-comment', openingId: 'test' }),
    ).toThrow(/Missing move explanation/);

    expect(() =>
      convertPgnLine('1. e4 {ok}', { lineId: 'short', openingId: 'test' }),
    ).toThrow(/at least two moves/);

    expect(() => parsePgn('1. e4 (1. d4) e5')).toThrow(/variations are not supported/i);
  });

  it('generates stable catalogue data between repeated loads', async () => {
    const first = await loadCatalog();
    const second = await loadCatalog();
    expect(first).toEqual(second);
    expect(first).toEqual(data);
  });

  it('explains move-order choices in every line', () => {
    const moveOrderCue =
      /move[\s-]order|rather than|instead|whereas|compared|unlike|before .*because|if .*first|came first|delayed/i;
    for (const opening of data.openings) {
      for (const line of opening.lines) {
        const explained = line.moves.filter((move) => moveOrderCue.test(move.explanation));
        expect(explained.length, `${line.id} should explain a move-order choice`).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('keeps the sample opening groups and learner colours', () => {
    expect(data.openings.length).toBeGreaterThanOrEqual(3);
    for (const opening of data.openings) {
      expect(opening.lines.length).toBeGreaterThanOrEqual(10);
    }

    const sicilian = data.openings.find((opening) => opening.id === 'sicilian-defense');
    expect(sicilian).toBeDefined();
    expect(new Set(sicilian?.lines.map((line) => line.learnerColor))).toEqual(new Set(['black']));

    const london = data.openings.find((opening) => opening.id === 'london-system');
    expect(london).toBeDefined();
    expect(new Set(london?.lines.map((line) => line.learnerColor))).toEqual(new Set(['white']));
  });
});
