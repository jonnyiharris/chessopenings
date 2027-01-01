import { Chess, type Square } from 'chess.js';

/**
 * A log of moves the learner actually got wrong.
 *
 * The point is to make the trainer's commentary improvable: a mistake played
 * here becomes a candidate for a "why this is bad" note, which lands in
 * `data/mistake-explanations.json` and is compiled into the move's `wrongMoves`
 * by the build. Nothing about this log changes how the app teaches by itself.
 */

export type MistakeContext = 'walkthrough' | 'review';

export interface MistakeRecord {
  /** Line the position came from, e.g. `italian-game/classical-bg5-pin`. */
  lineId: string;
  openingId: string;
  lineName: string;
  /** 1-based ply of the position that was being played. */
  ply: number;
  /** Position as it stood when the learner was to move. */
  fenBefore: string;
  /** The move the line wanted. */
  expectedUci: string;
  expectedSan: string;
  /** What the learner actually played. */
  attemptUci: string;
  attemptSan: string;
  /** Where the attempted move was offered from. */
  context: MistakeContext;
  /** How many times this exact mistake has been played. */
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
}

export interface MistakeLog {
  version: 1;
  records: Record<string, MistakeRecord>;
}

export const MISTAKE_STORAGE_KEY = 'chess-opening-trainer:mistakes:v1';

/** Keep the log bounded; oldest-played entries are dropped first. */
export const MAX_RECORDS = 400;

export function emptyMistakeLog(): MistakeLog {
  return { version: 1, records: {} };
}

/** Stable identity for "the same mistake": same position, same attempted move. */
export function mistakeKey(lineId: string, ply: number, attemptUci: string): string {
  return `${lineId}#${ply}:${attemptUci.toLowerCase()}`;
}

/** UCI move → SAN in the given position, or '' when it is not legal there. */
export function sanForUci(fen: string, uci: string): string {
  if (!/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) return '';
  try {
    const chess = new Chess(fen);
    const played = chess.move({
      from: uci.slice(0, 2) as Square,
      to: uci.slice(2, 4) as Square,
      ...(uci[4] ? { promotion: uci[4] } : {}),
    });
    return played?.san ?? '';
  } catch {
    return '';
  }
}

export interface MistakeInput {
  lineId: string;
  openingId: string;
  lineName: string;
  ply: number;
  fenBefore: string;
  expectedUci: string;
  expectedSan: string;
  attemptUci: string;
  context: MistakeContext;
  now?: Date;
}

function trimToLimit(log: MistakeLog): MistakeLog {
  const entries = Object.entries(log.records);
  if (entries.length <= MAX_RECORDS) return log;
  const keep = entries
    .sort((a, b) => Date.parse(b[1].lastSeenAt) - Date.parse(a[1].lastSeenAt))
    .slice(0, MAX_RECORDS);
  return { version: 1, records: Object.fromEntries(keep) };
}

/**
 * Add one observed mistake, merging with an existing record for the same
 * position and move so repeated errors build up a count instead of flooding
 * the log. Returns a new log; never mutates the input.
 */
export function recordMistake(log: MistakeLog, input: MistakeInput): MistakeLog {
  const attemptUci = input.attemptUci.toLowerCase();
  // A move identical to the expected one is not a mistake.
  if (attemptUci === input.expectedUci.toLowerCase()) return log;
  const attemptSan = sanForUci(input.fenBefore, attemptUci);
  // Ignore anything that was not legal in that position.
  if (!attemptSan) return log;

  const key = mistakeKey(input.lineId, input.ply, attemptUci);
  const at = (input.now ?? new Date()).toISOString();
  const existing = log.records[key];

  const record: MistakeRecord = existing
    ? { ...existing, count: existing.count + 1, lastSeenAt: at }
    : {
        lineId: input.lineId,
        openingId: input.openingId,
        lineName: input.lineName,
        ply: input.ply,
        fenBefore: input.fenBefore,
        expectedUci: input.expectedUci.toLowerCase(),
        expectedSan: input.expectedSan,
        attemptUci,
        attemptSan,
        context: input.context,
        count: 1,
        firstSeenAt: at,
        lastSeenAt: at,
      };

  return trimToLimit({ version: 1, records: { ...log.records, [key]: record } });
}

function isMistakeRecord(value: unknown): value is MistakeRecord {
  if (typeof value !== 'object' || value === null) return false;
  const r = value as Record<string, unknown>;
  const strings = [
    'lineId',
    'openingId',
    'lineName',
    'fenBefore',
    'expectedUci',
    'expectedSan',
    'attemptUci',
    'attemptSan',
    'firstSeenAt',
    'lastSeenAt',
  ];
  if (!strings.every((field) => typeof r[field] === 'string')) return false;
  if (typeof r.ply !== 'number' || r.ply < 1) return false;
  if (typeof r.count !== 'number' || r.count < 1) return false;
  if (r.context !== 'walkthrough' && r.context !== 'review') return false;
  return true;
}

export interface LoadMistakeLogResult {
  log: MistakeLog;
  warning?: string;
}

export function loadMistakeLog(storage: Storage): LoadMistakeLogResult {
  let raw: string | null;
  try {
    raw = storage.getItem(MISTAKE_STORAGE_KEY);
  } catch {
    return { log: emptyMistakeLog() };
  }
  if (!raw) return { log: emptyMistakeLog() };

  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      (parsed as MistakeLog).version !== 1 ||
      typeof (parsed as MistakeLog).records !== 'object' ||
      (parsed as MistakeLog).records === null
    ) {
      throw new Error('Unexpected mistake log shape');
    }
    const records = (parsed as MistakeLog).records;
    const clean: Record<string, MistakeRecord> = {};
    for (const [key, value] of Object.entries(records)) {
      if (isMistakeRecord(value)) clean[key] = value;
    }
    return { log: { version: 1, records: clean } };
  } catch {
    return {
      log: emptyMistakeLog(),
      warning: 'Saved mistakes could not be read, so the mistake log was started fresh.',
    };
  }
}

export function saveMistakeLog(log: MistakeLog, storage: Storage): void {
  storage.setItem(MISTAKE_STORAGE_KEY, JSON.stringify(log));
}

export function clearMistakeLog(storage: Storage): void {
  storage.removeItem(MISTAKE_STORAGE_KEY);
}

/** All records, most recently played first. */
export function sortedMistakes(log: MistakeLog): MistakeRecord[] {
  return Object.values(log.records).sort(
    (a, b) => Date.parse(b.lastSeenAt) - Date.parse(a.lastSeenAt),
  );
}

export function mistakeCount(log: MistakeLog): number {
  return Object.keys(log.records).length;
}

/**
 * The export the enrichment step consumes. Deliberately plain: enough to
 * reconstruct each position and write an explanation without the app.
 */
export interface MistakeExport {
  version: 1;
  exportedAt: string;
  /** Bumped when a record's shape changes, so consumers can adapt. */
  app: 'chess-opening-trainer';
  mistakes: MistakeRecord[];
}

export function exportMistakes(log: MistakeLog, now = new Date()): MistakeExport {
  return {
    version: 1,
    exportedAt: now.toISOString(),
    app: 'chess-opening-trainer',
    mistakes: sortedMistakes(log),
  };
}
