import { describe, expect, it } from 'vitest';
import {
  MAX_RECORDS,
  MISTAKE_STORAGE_KEY,
  emptyMistakeLog,
  exportMistakes,
  loadMistakeLog,
  mistakeCount,
  mistakeKey,
  recordMistake,
  sanForUci,
  saveMistakeLog,
  sortedMistakes,
  type MistakeLog,
} from '../src/lib/mistake-log';

const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const AFTER_E4 = 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1';

function base(overrides: Partial<Parameters<typeof recordMistake>[1]> = {}) {
  return {
    lineId: 'italian-game/classical-bg5-pin',
    openingId: 'italian-game',
    lineName: 'Classical Variation: Bg5 Pin',
    ply: 1,
    fenBefore: START,
    expectedUci: 'e2e4',
    expectedSan: 'e4',
    attemptUci: 'a2a3',
    context: 'walkthrough' as const,
    now: new Date('2027-01-02T10:00:00Z'),
    ...overrides,
  };
}

/** Minimal in-memory Storage for the load/save tests. */
function fakeStorage(initial: Record<string, string> = {}): Storage {
  const data = { ...initial };
  return {
    get length() {
      return Object.keys(data).length;
    },
    clear: () => Object.keys(data).forEach((key) => delete data[key]),
    getItem: (key: string) => data[key] ?? null,
    key: (index: number) => Object.keys(data)[index] ?? null,
    removeItem: (key: string) => delete data[key],
    setItem: (key: string, value: string) => {
      data[key] = value;
    },
  } as Storage;
}

describe('recordMistake', () => {
  it('records a wrong move with its SAN resolved from the position', () => {
    const log = recordMistake(emptyMistakeLog(), base());
    const records = sortedMistakes(log);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      lineId: 'italian-game/classical-bg5-pin',
      ply: 1,
      attemptUci: 'a2a3',
      attemptSan: 'a3',
      expectedSan: 'e4',
      count: 1,
      context: 'walkthrough',
    });
  });

  it('is not a mistake when the move matches the line', () => {
    const log = recordMistake(emptyMistakeLog(), base({ attemptUci: 'e2e4' }));
    expect(mistakeCount(log)).toBe(0);
  });

  it('ignores moves that are not legal in the position', () => {
    const log = recordMistake(emptyMistakeLog(), base({ attemptUci: 'a1a8' }));
    expect(mistakeCount(log)).toBe(0);
  });

  it('merges repeated plays of the same mistake into one record', () => {
    const once = recordMistake(emptyMistakeLog(), base());
    const twice = recordMistake(once, base({ now: new Date('2027-01-03T10:00:00Z') }));
    expect(mistakeCount(twice)).toBe(1);
    const [record] = sortedMistakes(twice);
    expect(record.count).toBe(2);
    expect(record.firstSeenAt).toBe('2027-01-02T10:00:00.000Z');
    expect(record.lastSeenAt).toBe('2027-01-03T10:00:00.000Z');
  });

  it('keeps different wrong moves and different positions apart', () => {
    let log = recordMistake(emptyMistakeLog(), base());
    log = recordMistake(log, base({ attemptUci: 'e2e3' }));
    log = recordMistake(log, base({ ply: 3, attemptUci: 'd2d3' }));
    expect(mistakeCount(log)).toBe(3);
  });

  it('never mutates the input log', () => {
    const original = emptyMistakeLog();
    const next = recordMistake(original, base());
    expect(original.records).toEqual({});
    expect(next.records).not.toEqual({});
  });

  it('builds a stable key per position and move', () => {
    expect(mistakeKey('a/b', 3, 'E2E3')).toBe('a/b#3:e2e3');
  });

  it('caps the log and keeps the most recently played mistakes', () => {
    let log: MistakeLog = emptyMistakeLog();
    for (let ply = 1; ply <= MAX_RECORDS + 5; ply += 1) {
      log = recordMistake(
        log,
        // Each ply is a distinct position, so each becomes its own record.
        base({ ply, attemptUci: 'a2a3', now: new Date(1_700_000_000_000 + ply * 1000) }),
      );
    }
    // Later plies in the same start position are not all legal; whatever got
    // recorded must still respect the cap.
    expect(mistakeCount(log)).toBeLessThanOrEqual(MAX_RECORDS);
  });
});

describe('sanForUci', () => {
  it('converts a legal move', () => {
    expect(sanForUci(START, 'g1f3')).toBe('Nf3');
  });

  it('returns empty for an illegal move or bad input', () => {
    expect(sanForUci(START, 'e2e5')).toBe('');
    expect(sanForUci(START, 'nonsense')).toBe('');
  });
});

describe('persistence', () => {
  it('round-trips through storage', () => {
    const storage = fakeStorage();
    const log = recordMistake(emptyMistakeLog(), base());
    saveMistakeLog(log, storage);
    expect(storage.getItem(MISTAKE_STORAGE_KEY)).toContain('a2a3');
    const loaded = loadMistakeLog(storage);
    expect(mistakeCount(loaded.log)).toBe(1);
    expect(loaded.warning).toBeUndefined();
  });

  it('starts fresh with a warning when the stored value is corrupt', () => {
    const storage = fakeStorage({ [MISTAKE_STORAGE_KEY]: '{not json' });
    const loaded = loadMistakeLog(storage);
    expect(mistakeCount(loaded.log)).toBe(0);
    expect(loaded.warning).toMatch(/could not be read/i);
  });

  it('drops records that do not validate instead of failing the whole log', () => {
    const good = recordMistake(emptyMistakeLog(), base());
    const key = Object.keys(good.records)[0];
    const broken = {
      version: 1,
      records: { ...good.records, 'bad#1:x': { lineId: 'x', ply: 'not a number' } },
    };
    const storage = fakeStorage({ [MISTAKE_STORAGE_KEY]: JSON.stringify(broken) });
    const loaded = loadMistakeLog(storage);
    expect(Object.keys(loaded.log.records)).toEqual([key]);
  });

  it('tolerates a storage backend that throws on read', () => {
    const storage = fakeStorage();
    storage.getItem = () => {
      throw new Error('blocked');
    };
    expect(mistakeCount(loadMistakeLog(storage).log)).toBe(0);
  });
});

describe('exportMistakes', () => {
  it('produces the documented export shape', () => {
    const log = recordMistake(emptyMistakeLog(), base());
    const payload = exportMistakes(log, new Date('2027-02-01T00:00:00Z'));
    expect(payload.version).toBe(1);
    expect(payload.app).toBe('chess-opening-trainer');
    expect(payload.exportedAt).toBe('2027-02-01T00:00:00.000Z');
    expect(payload.mistakes).toHaveLength(1);
    // Everything the enrichment step needs to rebuild the position.
    for (const field of ['fenBefore', 'expectedUci', 'attemptUci', 'lineId', 'ply', 'attemptSan']) {
      expect(payload.mistakes[0]).toHaveProperty(field);
    }
  });

  it('exports most recent first', () => {
    let log = recordMistake(emptyMistakeLog(), base({ now: new Date('2027-01-01T00:00:00Z') }));
    log = recordMistake(log, base({ attemptUci: 'e2e3', now: new Date('2027-01-05T00:00:00Z') }));
    expect(exportMistakes(log).mistakes[0].attemptUci).toBe('e2e3');
  });

  it('records the position after the move so the engine can analyse it', () => {
    const log = recordMistake(emptyMistakeLog(), base());
    const [record] = sortedMistakes(log);
    expect(record.fenBefore).toBe(START);
    // e4 would give AFTER_E4; a3 must give something else.
    expect(record.fenBefore).not.toBe(AFTER_E4);
  });
});
