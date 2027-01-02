#!/usr/bin/env node
/**
 * Turn recorded mistakes into "why this move is wrong" notes.
 *
 * Input : a mistake export from the app (Mistake log → Export log)
 * Output: appended entries in data/mistake-explanations.json, which
 *         build-openings.mjs compiles into each move's wrongMoves array.
 *
 * By default the explanation is derived from the bundled Stockfish engine, so
 * it is factual, offline, and costs nothing. Pass --llm to have a local
 * OpenAI-compatible model (Ollama by default) rewrite the facts into prose.
 *
 *   node scripts/enrich-mistakes.mjs chess-mistakes-2027-01-02.json
 *   node scripts/enrich-mistakes.mjs mistakes.json --llm
 *   node scripts/enrich-mistakes.mjs mistakes.json --dry-run
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Chess } from 'chess.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CATALOG_FILE = path.join(ROOT, 'src', 'data', 'openings.generated.json');
const OUT_FILE = path.join(ROOT, 'data', 'mistake-explanations.json');
const ENGINE_JS = path.join(ROOT, 'public', 'engine', 'stockfish-19-lite-single.js');
const ENGINE_WASM = path.join(ROOT, 'public', 'engine', 'stockfish-19-lite-single.wasm');

const DEPTH = Number(process.env.ENRICH_DEPTH ?? 14);

/** Squares whose occupation counts as a central pawn break in a plan. */
const CENTRE_SQUARES = new Set(['d4', 'e4', 'c4', 'd5', 'e5', 'c5']);

function parseArgs(argv) {
  const args = { file: null, llm: false, dryRun: false, limit: Infinity };
  for (const arg of argv) {
    if (arg === '--llm') args.llm = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg.startsWith('--limit=')) args.limit = Number(arg.split('=')[1]);
    else if (!arg.startsWith('--')) args.file = arg;
  }
  return args;
}

/**
 * The engine ships as a browser worker + ESM-incompatible bundle; copy it to a
 * .cjs so Node can run it, keeping the .wasm alongside for its loader.
 */
async function prepareEngine() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'chess-engine-'));
  const js = path.join(dir, 'engine.cjs');
  await fs.copyFile(ENGINE_JS, js);
  await fs.copyFile(ENGINE_WASM, path.join(dir, 'engine.wasm'));
  return { js, dir };
}

function createEngineProcess(enginePath) {
  const child = spawn(process.execPath, [enginePath], { stdio: 'pipe' });
  const lines = [];
  child.stdout.on('data', (chunk) => {
    for (const line of chunk.toString().split('\n')) {
      if (line.trim()) lines.push(line.trim());
    }
  });
  child.stderr.on('data', () => {
    // The engine chatters on stderr; ignore it.
  });

  const send = (command) => child.stdin.write(`${command}\n`);

  /** Resolve with the first line at or after `fromIndex` that matches. */
  const waitFor = (matcher, timeoutMs, fromIndex = 0) =>
    new Promise((resolve, reject) => {
      const started = Date.now();
      const tick = () => {
        for (let i = fromIndex; i < lines.length; i += 1) {
          if (matcher(lines[i])) {
            resolve({ line: lines[i], index: i });
            return;
          }
        }
        if (Date.now() - started > timeoutMs) {
          reject(new Error(`Engine timed out waiting after ${timeoutMs}ms`));
          return;
        }
        setTimeout(tick, 20);
      };
      tick();
    });

  /**
   * Run one search and collect everything it printed.
   *
   * `startedAt` must be captured *before* the position/go commands are sent, and
   * the bestmove must be looked for at or after it. Scanning the whole buffer
   * returns the previous search's bestmove, which silently pairs one position's
   * score and variation with another position.
   */
  async function search(fen, depth) {
    const startedAt = lines.length;
    send(`position fen ${fen}`);
    send(`go depth ${depth}`);
    const { index } = await waitFor((line) => line.startsWith('bestmove'), 60000, startedAt);
    // Barrier: everything the search printed is already in `lines` before
    // bestmove, so no settling delay is needed — but blocking the next position
    // until the engine is idle is what stops one search's info lines being read
    // as another's. `isready`/`readyok` after bestmove guarantees that.
    send('isready');
    await waitFor((line) => line === 'readyok', 10000, index);
    return { printed: lines.slice(startedAt, index), bestLine: lines[index] };
  }

  return { child, send, waitFor, search, lines };
}

/**
 * Evaluate a position; returns the score plus the principal variation, which is
 * what the plan reading needs. `pv` is a list of UCI moves from this position.
 */
async function evaluate(engine, fen) {
  const { printed, bestLine } = await engine.search(fen, DEPTH);

  // Take the deepest completed iteration, not the last or the longest line:
  // Stockfish prints one info line per iteration, and "longest pv" can pick a
  // stale variation whose move colour order no longer matches the position.
  const infos = printed
    .filter((line) => /score (cp|mate)/.test(line) && /\bpv\b/.test(line))
    .map((line) => ({
      line,
      depth: Number(/ depth (\d+)/.exec(line)?.[1] ?? 0),
      pv: (/ pv (.+)$/.exec(line)?.[1] ?? '').split(' ').filter(Boolean),
    }));
  infos.sort((a, b) => b.depth - a.depth);
  const scoreLine = infos[0]?.line ?? '';
  const pv = infos[0]?.pv ?? [];
  const mate = /score mate (-?\d+)/.exec(scoreLine);
  const cp = /score cp (-?\d+)/.exec(scoreLine);
  const bestMove = /^bestmove\s+(\S+)/.exec(bestLine)?.[1] ?? null;

  const sideToMove = fen.split(' ')[1];
  const sign = sideToMove === 'b' ? -1 : 1;
  if (mate) {
    const moves = Number(mate[1]);
    // Mate scores stay ordered, and are clearly decisive.
    const magnitude = 10000 - Math.min(Math.abs(moves), 50) * 10;
    return { cp: (moves > 0 ? magnitude : -magnitude) * sign, mateToMove: moves * sign, bestMove, pv };
  }
  return { cp: cp ? Number(cp[1]) * sign : 0, mateToMove: null, bestMove, pv };
}

/**
 * Structural reading of a principal variation: what the plan actually does,
 * rather than what number it produces.
 *
 * The variation starts from `fen`, so the first move belongs to whoever is to
 * move there — which is usually the opponent of the learner, since they have
 * just moved. Plies are filtered by the colour that owns them.
 */
function readPlan(fen, ucis, ownColour) {
  const { played } = replay(fen, ucis.slice(0, 12));
  // Filter on the colour chess.js reports for each move rather than on the
  // index: if replay stops early or skips a move, index parity would silently
  // attribute the opponent's moves to the learner (it reported Black's ...Nxc3
  // as a White move). The move's own colour cannot drift.
  const ownPlies = played.filter((move) => move.colour === ownColour);
  // A *break* is a forward pawn push into the centre. A capture is not a break:
  // counting them made the notes call dxc5 and exf4 "the central break", which
  // reads as nonsense because those are exchanges, not space-gaining pushes.
  const centralPushes = ownPlies.filter((move) => {
    if (move.piece !== 'p' || move.captured) return false;
    if (!CENTRE_SQUARES.has(move.to)) return false;
    const forward = move.colour === 'w' ? Number(move.to[1]) > Number(move.from[1]) : Number(move.to[1]) < Number(move.from[1]);
    return forward;
  });
  return {
    own: ownPlies,
    firstCentralPush: centralPushes[0] ?? null,
    developingMoves: ownPlies.filter((move) => move.piece === 'n' || move.piece === 'b'),
    castled: ownPlies.some((move) => move.isCastle),
  };
}

/** Replay UCI moves from a FEN, keeping the facts a note may cite. */
function replay(fen, ucis) {
  const chess = new Chess(fen);
  const played = [];
  for (const uci of ucis) {
    try {
      const move = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        ...(uci[4] ? { promotion: uci[4] } : {}),
      });
      if (!move) break;
      played.push({
        san: move.san,
        piece: move.piece,
        colour: move.color,
        captured: move.captured ?? null,
        from: move.from,
        to: move.to,
        isCastle: /^O-O/.test(move.san),
      });
    } catch {
      break;
    }
  }
  return { played, chess };
}

/** The opponent's immediate reply in a variation, with its capture details. */
function firstReply(fen, pv) {
  if (!pv.length) return null;
  return replay(fen, [pv[0]]).played[0] ?? null;
}

const PIECE_WORDS = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

/**
 * Build the note from measured facts, with one hard rule: never assert that a
 * move "prepares" or "unlocks" something unless the engine's plan actually
 * changes because of it.
 *
 * The earlier version skipped that check and produced confidently false notes —
 * "O-O prepares c5", "Nf6 prepares c5", "Bg3 prepares c4". The pattern was to
 * find the first central pawn push anywhere in the engine's continuation and
 * credit the move with it, which is not a relationship the data supports.
 */
function composeExplanation({ attemptSan, expectedSan, attemptFacts, lineFacts, attemptPlan, linePlan, tryMove, replyToAttempt, replyToLine, material }) {
  const concessions = findConcessions({
    attemptSan,
    expectedSan,
    attemptFacts,
    lineFacts,
    replyToAttempt,
    replyToLine,
    material,
    attemptPlan,
    linePlan,
    tryMove,
  });

  // Nothing measurable is worse: say that, rather than padding with neutral
  // description of both moves.
  if (concessions.length === 0) {
    return {
      text: `Nothing measurable is worse after ${attemptSan}: material and the plan come out the same as after ${expectedSan}, so this leaves the line rather than damaging your position.`,
      verdict: 'leaves-line',
      concessions,
    };
  }

  // Lead with the most concrete concession; three is plenty for a study note.
  const parts = concessions
    .slice(0, 3)
    .map((c, index) => describeConcession(c, attemptSan, expectedSan, index === 0));
  return { text: parts.join(' '), verdict: 'falls-short', concessions };
}

/**
 * Facts that do not depend on any engine search, read straight off the board:
 * who attacks what, and what the move actually does. These are what make it
 * safe to let a language model write prose — it is given statements it cannot
 * contradict, rather than a position to speculate about.
 */
const PIECE_NAME = { p: 'pawn', n: 'knight', b: 'bishop', r: 'rook', q: 'queen', k: 'king' };

function squareThreats(fen, square) {
  const chess = new Chess(fen);
  const piece = chess.get(square);
  if (!piece) return null;
  const enemy = piece.color === 'w' ? 'b' : 'w';
  const attackers = chess.attackers(square, enemy).map((from) => ({
    from,
    piece: PIECE_NAME[chess.get(from)?.type ?? 'p'],
  }));
  const defenders = chess.attackers(square, piece.color);
  return {
    square,
    piece: PIECE_NAME[piece.type],
    colour: piece.color,
    attackers,
    defenders: defenders.length,
    attacked: attackers.length > 0,
    defended: defenders.length > 0,
  };
}

/** Describe the move played, plus the threat picture on its from/to squares. */
function moveFacts(fenBefore, uci) {
  const chess = new Chess(fenBefore);
  const from = uci.slice(0, 2);
  const to = uci.slice(2, 4);
  const before = squareThreats(fenBefore, from);
  let played;
  try {
    played = chess.move({ from, to, ...(uci[4] ? { promotion: uci[4] } : {}) });
  } catch {
    return null;
  }
  if (!played) return null;
  const after = squareThreats(chess.fen(), played.to);
  return {
    san: played.san,
    from: played.from,
    to: played.to,
    piece: PIECE_NAME[played.piece],
    captured: played.captured ? PIECE_NAME[played.captured] : null,
    isCastle: /^O-O/.test(played.san),
    isCheck: chess.isCheck(),
    before,
    after,
    fenAfter: chess.fen(),
  };
}

function describeThreats(threats) {
  if (!threats) return 'nothing';
  const bits = [];
  if (threats.attackers.length) {
    bits.push(`attacked by ${threats.attackers.map((a) => `${a.piece} on ${a.from}`).join(' and ')}`);
  } else {
    bits.push('not attacked');
  }
  bits.push(threats.defended ? `defended ${threats.defenders}x` : 'undefended');
  return bits.join(', ');
}

/** A plain-text fact sheet for one mistake. Everything here is measured. */
function buildFactSheet({ attemptFacts, lineFacts, replyToAttempt, replyToLine, linePlan, attemptPlan, moveNumber, sideToMove, material }) {
  const lines = [];
  lines.push(`Move number: ${moveNumber}. Side to move: ${sideToMove === 'w' ? 'White' : 'Black'}.`);
  lines.push('');
  lines.push(`THE MOVE PLAYED: ${attemptFacts.san}`);
  lines.push(`  piece: ${attemptFacts.piece}, ${attemptFacts.from} to ${attemptFacts.to}${attemptFacts.isCastle ? ' (castling)' : ''}`);
  if (attemptFacts.captured) lines.push(`  it captures a ${attemptFacts.captured}`);
  if (attemptFacts.isCheck) lines.push('  it gives check');
  lines.push(`  the piece was ${describeThreats(attemptFacts.before)} where it stood on ${attemptFacts.from}`);
  if (attemptFacts.to !== attemptFacts.from) {
    lines.push(`  after the move the piece on ${attemptFacts.to} is ${describeThreats(attemptFacts.after)}`);
  }
  if (attemptFacts.before?.attacked && attemptFacts.after?.square === attemptFacts.to) {
    lines.push(`  so the move ${attemptFacts.after.attacked ? 'does NOT fix' : 'escapes'} the attack on that piece`);
  }
  if (replyToAttempt) {
    lines.push(`  the engine's reply to it is ${replyToAttempt.san}${replyToAttempt.captured ? `, taking the ${PIECE_NAME[replyToAttempt.captured] ?? 'piece'} on ${replyToAttempt.to}` : ', taking nothing'}`);
  }
  if (attemptPlan?.firstCentralPush) {
    lines.push(`  the plan that follows contains the central pawn push ${attemptPlan.firstCentralPush.san}`);
  } else {
    lines.push('  the plan that follows contains no central pawn push');
  }
  lines.push('');
  lines.push(`THE LINE'S MOVE: ${lineFacts.san}`);
  lines.push(`  piece: ${lineFacts.piece}, ${lineFacts.from} to ${lineFacts.to}${lineFacts.isCastle ? ' (castling)' : ''}`);
  if (lineFacts.captured) lines.push(`  it captures a ${lineFacts.captured}`);
  lines.push(`  the piece was ${describeThreats(lineFacts.before)} where it stood on ${lineFacts.from}`);
  if (lineFacts.to !== lineFacts.from) {
    lines.push(`  after the move the piece on ${lineFacts.to} is ${describeThreats(lineFacts.after)}`);
  }
  if (replyToLine) {
    lines.push(`  the engine's reply to it is ${replyToLine.san}${replyToLine.captured ? `, taking the ${PIECE_NAME[replyToLine.captured] ?? 'piece'} on ${replyToLine.to}` : ', taking nothing'}`);
  }
  if (linePlan?.firstCentralPush) {
    lines.push(`  the plan that follows contains the central pawn push ${linePlan.firstCentralPush.san}`);
  } else {
    lines.push('  the plan that follows contains no central pawn push');
  }

  // Material a few moves ahead, but only when the two continuations actually
  // diverge. Reported from the mover's point of view, because "White is ahead"
  // says nothing useful to someone practising Black.
  if (material && Math.abs(material.swing) >= 1) {
    const sign = sideToMove === 'w' ? 1 : -1;
    const attemptForPlayer = material.attemptEnd * sign;
    const lineForPlayer = material.lineEnd * sign;
    const worseOff = lineForPlayer - attemptForPlayer;
    lines.push('');
    lines.push('MATERIAL A FEW MOVES AHEAD (counted in pawns: pawn 1, knight/bishop 3, rook 5, queen 9; seen from the player who moved):');
    lines.push(`  after the move played: ${material.attemptMoves || 'no continuation'} — the player ends ${attemptForPlayer === 0 ? 'level' : `${Math.abs(attemptForPlayer)} ${attemptForPlayer > 0 ? 'up' : 'down'}`}`);
    lines.push(`  after the line's move: ${material.lineMoves || 'no continuation'} — the player ends ${lineForPlayer === 0 ? 'level' : `${Math.abs(lineForPlayer)} ${lineForPlayer > 0 ? 'up' : 'down'}`}`);
    lines.push(
      worseOff === 0
        ? '  the two end level, so material is not the difference.'
        : `  so the move played leaves the player ${Math.abs(worseOff)} material ${worseOff > 0 ? 'better' : 'worse'} than the line's move does.`,
    );
  }

  return lines.join('\n');
}

/** Every "piece@square" claim that is actually true in any of the given positions. */
function pieceSquaresFor(fens) {
  const allowed = new Set();
  for (const fen of fens) {
    const chess = new Chess(fen);
    for (const row of chess.board()) {
      for (const cell of row) {
        if (cell) allowed.add(`${PIECE_NAME[cell.type]}@${cell.square}`);
      }
    }
  }
  return allowed;
}

/**
 * Read LLM credentials from .env.local.
 *
 * The interactive shell has them; the upload pipeline started by systemd does
 * not, and a rebuild that silently loses its key would fall back to the plain
 * notes without saying why.
 */
async function loadEnvLocal() {
  try {
    const raw = await fs.readFile(path.join(ROOT, '.env.local'), 'utf8');
    for (const line of raw.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const eq = trimmed.indexOf('=');
      if (eq < 0) continue;
      const key = trimmed.slice(0, eq).trim();
      const value = trimmed.slice(eq + 1).trim().replace(/^["']|["']$/g, '');
      if (key && !(key in process.env)) process.env[key] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

/** Piece values for counting material; the king never matters for a count. */
const MATERIAL_VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/** White-minus-black material, in pawns. */
function materialBalance(fen) {
  const chess = new Chess(fen);
  let balance = 0;
  for (const row of chess.board()) {
    for (const cell of row) {
      if (!cell) continue;
      const value = MATERIAL_VALUE[cell.type] ?? 0;
      balance += cell.color === 'w' ? value : -value;
    }
  }
  return balance;
}

/**
 * Play the engine's continuation forward and report material at the end.
 *
 * This is the "look a few moves ahead" the notes were missing: a move that
 * drops a piece usually only shows up when the captures are actually resolved,
 * and counting pieces is something a fact sheet can state without guessing.
 */
function materialAhead(fen, pvMoves, plies = 8) {
  const chess = new Chess(fen);
  const played = [];
  for (const uci of pvMoves.slice(0, plies)) {
    try {
      const move = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        ...(uci[4] ? { promotion: uci[4] } : {}),
      });
      if (!move) break;
      played.push(move.san);
    } catch {
      break;
    }
  }
  return {
    endBalance: materialBalance(chess.fen()),
    startBalance: materialBalance(fen),
    moves: played,
  };
}


/**
 * Work out what the played move concedes *relative to the line's move*.
 *
 * The note used to describe both moves symmetrically, which read like a summary
 * of the engine output. What a learner needs is the asymmetry: the things that
 * are worse after their move than after the correct one. Each concession is a
 * measured comparison, so the list is ordered by how concrete it is.
 */
function findConcessions({ attemptSan, expectedSan, attemptFacts, lineFacts, replyToAttempt, replyToLine, material, attemptPlan, linePlan, tryMove }) {
  const out = [];

  // 1. Material that is actually gone a few moves later.
  if (typeof material?.delta === 'number' && material.delta > 0) {
    out.push({ type: 'material', amount: material.delta, line: material.lineMoves });
  }

  // 2. The engine captures something straight away, and does not after the line's move.
  if (replyToAttempt?.captured && !replyToLine?.captured) {
    out.push({
      type: 'capture',
      san: replyToAttempt.san,
      piece: PIECE_NAME[replyToAttempt.captured] ?? 'piece',
      square: replyToAttempt.to,
    });
  }

  // 3. A piece left attacked with no defender, where the line's move does not.
  const hangingAfterAttempt = attemptFacts?.after?.attacked && !attemptFacts.after.defended;
  const hangingAfterLine = lineFacts?.after?.attacked && !lineFacts.after.defended;
  if (hangingAfterAttempt && !hangingAfterLine) {
    out.push({
      type: 'hanging',
      piece: attemptFacts.piece,
      square: attemptFacts.to,
      attackers: attemptFacts.after.attackers,
    });
  }

  // 4. The line keeps a central break that the played move gives up.
  if (linePlan?.firstCentralPush && !attemptPlan?.firstCentralPush) {
    out.push({ type: 'no-break', breakSan: linePlan.firstCentralPush.san });
  }

  // 5. The engine simply plays the line's move next, so the move cost a tempo.
  if (tryMove?.san === expectedSan) {
    out.push({ type: 'tempo', san: expectedSan });
  }

  // Overlapping concessions describe the same event: if the engine simply takes
  // the piece, that *is* the loss, so the hanging/material restatements are
  // dropped rather than repeating it three times.
  if (out.some((c) => c.type === 'capture')) {
    return out.filter((c) => c.type !== 'hanging' && c.type !== 'material');
  }
  return out;
}

/** Sentences for each concession, most concrete first. Nothing inferred. */
function describeConcession(concession, attemptSan, expectedSan, isFirst = true) {
  switch (concession.type) {
    case 'material':
      return `Following the engine's own line, ${attemptSan} ends ${concession.amount} of material worse for you than ${expectedSan} does.`;
    case 'capture':
      return `The engine answers ${attemptSan} by taking your ${concession.piece} on ${concession.square} with ${concession.san}; after ${expectedSan} that capture is not available.`;
    case 'hanging':
      return `After ${attemptSan} your ${concession.piece} on ${concession.square} is left attacked with no defender, because the move does nothing about ${concession.attackers.map((a) => `the ${a.piece} on ${a.from}`).join(' and ')}.`;
    case 'no-break':
      return isFirst
        ? `${attemptSan} gives up the ${concession.breakSan} break that ${expectedSan} keeps available, leaving no central pawn push in the plan.`
        : `It also gives up the ${concession.breakSan} break that ${expectedSan} keeps available, leaving no central pawn push in the plan.`;
    case 'tempo':
      return isFirst
        ? `The engine plays ${expectedSan} next anyway, so ${attemptSan} costs a tempo.`
        : `The engine plays ${expectedSan} next anyway, so the move costs a tempo as well.`;
    default:
      return '';
  }
}

/**
 * A fact sheet containing only the concessions, for the model to phrase.
 *
 * Deliberately not a description of both moves: the model was summarising the
 * whole comparison because that is what it was given. Given only the ways the
 * played move is worse, it has nothing to summarise but the damage.
 */
function buildConcessionFactSheet({ attemptSan, expectedSan, attemptFacts, lineFacts, concessions }) {
  const lines = [];
  lines.push(`THE MOVE PLAYED: ${attemptSan} (${attemptFacts.piece}, ${attemptFacts.from} to ${attemptFacts.to})`);
  lines.push(`THE LINE'S MOVE: ${expectedSan} (${lineFacts.piece}, ${lineFacts.from} to ${lineFacts.to})`);
  lines.push('');
  lines.push('WHAT THE MOVE PLAYED CONCEDES, MEASURED AGAINST THE LINE:');
  for (const concession of concessions) {
    switch (concession.type) {
      case 'material':
        lines.push(`  - ${concession.amount} of material ends up gone for the player, following the engine's own continuation.`);
        break;
      case 'capture':
        lines.push(`  - the engine answers by taking the player's ${concession.piece} on ${concession.square}, with ${concession.san}.`);
        break;
      case 'hanging':
        lines.push(`  - the player's ${concession.piece} on ${concession.square} is left attacked with no defender, by ${concession.attackers.map((a) => `the ${a.piece} on ${a.from}`).join(' and ')}.`);
        break;
      case 'no-break':
        lines.push(`  - the central pawn break ${concession.breakSan} that the line keeps is given up; no central pawn push remains in the plan.`);
        break;
      case 'tempo':
        lines.push(`  - the engine plays ${concession.san} next anyway, so a tempo is lost.`);
        break;
      default:
        break;
    }
  }
  return lines.join('\n');
}

/** SAN-looking tokens, so prose can be checked against the moves that exist. */
function sanTokens(text) {
  return (text.match(/\b(?:O-O(?:-O)?|[KQRBN][a-h]?[1-8]?x?[a-h][1-8]|[a-h]x[a-h][1-8](?:=[QRBN])?|[a-h][1-8](?:=[QRBN])?)[+#]?/g) ?? [])
    .map((s) => s.replace(/[+#]/g, ''));
}

/**
 * Reject prose that asserts something the fact sheet does not support.
 *
 * This is the whole point of the grounded design: the model may phrase the
 * measured facts, but a note that names a square no piece occupies — "the e5
 * pawn" in a position with no e5 pawn — must never reach the learner.
 */
function validateGroundedNote(text, allowed) {
  const problems = [];
  const plain = text.replace(/[+#]/g, '');

  for (const san of sanTokens(plain)) {
    // A bare square like "f4" is a reference, not a move claim; those are
    // checked by the piece/square test below instead.
    if (/^[a-h][1-8]$/.test(san)) continue;
    if (!allowed.sans.has(san)) problems.push(`mentions move ${san}, which is not in the position`);
  }
  const pieceSquare = /(pawn|knight|bishop|rook|queen|king)s?\s+(?:on|to|from)\s+([a-h][1-8])/gi;
  let match;
  while ((match = pieceSquare.exec(plain)) !== null) {
    const [, piece, square] = match;
    if (!allowed.pieceSquares.has(`${piece.toLowerCase()}@${square}`)) {
      problems.push(`says "${piece} on ${square}", but no ${piece} is there in either position`);
    }
  }
  // Material may not be described by the model at all: it got the direction
  // backwards repeatedly ("one pawn up ... so one pawn worse"). Word numbers
  // slipped past a digit-only check, so the words are banned too, and the
  // counted comparison is appended by the deterministic layer instead.
  if (
    /\bmaterial\b/i.test(text) ||
    /\d+(?:\.\d+)?\s*(?:pawns?|points?)|centipawn/i.test(text) ||
    /\b(?:one|two|three|four|five|six)\s+(?:pawns?|points?)\b/i.test(text)
  ) {
    problems.push('mentions material; that is added separately');
  }
  const wantsPiece =
    /\b(?:wins?|winning|loses?|losing|drops?|dropping)\s+(?:a|an|the)?\s*(knight|bishop|rook|queen)\b/i.test(text) ||
    /\b(?:a|an)\s+(knight|bishop|rook|queen)\s+(?:ahead|up|more)\b/i.test(text);
  if (wantsPiece) {
    problems.push('claims a piece is won or lost; that is not measured');
  }
  if (/\b(prepares?|prepared|preparing|unlocks?|unlocked)\b/i.test(text)) {
    problems.push('makes an unverified causal claim');
  }
  // Vague positional filler is where models invent things the facts do not
  // cover — "avoids blocking the f1-bishop" appeared in a note about Nd2, which
  // is not even on that bishop's diagonal. Only measured statements are allowed.
  if (/\b(blocks?|blocking|develops?|developing|controls?|controlling|pressure|supports?|supporting|avoids?|avoiding|frees?|freeing|active|harmoni\w*|coordinat\w*)\b/i.test(text)) {
    problems.push('adds positional commentary that the facts do not support');
  }
  // Naming the move is required, but "castles" is a legitimate way to name O-O.
  const namesPlayed =
    text.includes(allowed.attemptSan) ||
    (/^O-O/.test(allowed.attemptSan) && /\bcastle/i.test(text));
  if (!allowed.sans.size || !namesPlayed) {
    problems.push('does not name the move that was played');
  }
  // Every concession in the sheet must survive into the prose.
  for (const token of allowed.required ?? []) {
    if (!text.toLowerCase().includes(token.toLowerCase())) {
      problems.push(`drops the concession "${token}"`);
    }
  }
  return problems;
}
/**
 * Ask the hosted model to phrase the measured facts.
 *
 * The model is never given an open question. It receives a fact sheet built
 * from the board (attackers, defenders, what the move does) and the two engine
 * continuations, and is told to describe the consequence using only those
 * facts. Anything it invents is caught by validateGroundedNote and the
 * deterministic text is used instead, so a wrong sentence can never ship.
 */
/**
 * Ask the hosted model to phrase the measured facts.
 *
 * The model is never given an open question. It receives a fact sheet built
 * from the board (attackers, defenders, what the move does) and the two engine
 * continuations, and is told to describe the consequence using only those
 * facts. Anything it invents is caught by validateGroundedNote and the
 * deterministic text is used instead, so a wrong sentence can never ship.
 */
async function rewriteGrounded(factSheet, attemptSan, expectedSan) {
  const baseUrl = process.env.LLM_BASE_URL ?? 'https://api.deepinfra.com/v1/openai';
  const model = process.env.LLM_MODEL ?? 'deepseek-ai/DeepSeek-V4-Flash';
  const apiKey = process.env.LLM_API_KEY ?? process.env.DEEPINFRA_API_KEY ?? '';
  if (!apiKey) throw new Error('no LLM API key configured');

  const system = [
    'You write short chess notes for a club player. You are given the ways the played move is WORSE than the line\'s move.',
    'Rules:',
    '- Rephrase only those concessions. Mention every single one of them; add nothing else.',
    '- Do not describe the position in general, and do not describe what is good about either move.',
    '- Never add a move, square, piece or threat that is not in the sheet.',
    '- Do not use vague positional words such as develops, controls, blocks, supports, active, pressure.',
    '- Do not mention material, numbers, pawn counts or points - that is added separately.',
    '- Do not say a move "prepares" or "unlocks" anything.',
    '- Two or three sentences, plain prose, no preamble, no bullet points, no quotation marks.',
  ].join('\n');

  const user =
    'Fact sheet:\n' + factSheet + '\n\n' +
    'Write the note explaining what happened when ' + attemptSan +
    " was played, and what the line's move " + expectedSan + ' does about it.';

  const response = await fetch(baseUrl + '/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + apiKey },
    body: JSON.stringify({
      model,
      temperature: 0.2,
      max_tokens: 200,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    }),
    signal: AbortSignal.timeout(Number(process.env.LLM_TIMEOUT_MS ?? 60000)),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error('LLM responded ' + response.status + ': ' + body.slice(0, 120));
  }
  const payload = await response.json();
  const raw = payload.choices?.[0]?.message?.content?.trim();
  if (!raw) throw new Error('LLM returned no content');
  return cleanLlmOutput(raw);
}

/** Strip the preambles small models like to add. */
function cleanLlmOutput(raw) {
  let text = raw.trim();
  text = text.replace(/^```[a-z]*\n?/i, '').replace(/```$/, '');
  text = text.replace(
    /^(?:sure[,!]?\s*|here(?:'s| is)[^.:]*[.:]\s*|the note (?:can be )?(?:rewritten|written) as[^.:]*[.:]\s*|rewritten note[.:]\s*)/i,
    '',
  );
  text = text.replace(/^["'“](.*)["'”]$/s, '$1');
  // Drop trailing self-commentary such as "This note keeps the original…".
  text = text.replace(/\s*(?:This (?:note|version|rewrite)[^.]*\.)\s*$/i, '');
  return text.trim();
}

async function loadCatalog() {
  const raw = await fs.readFile(CATALOG_FILE, 'utf8');
  return JSON.parse(raw);
}

function findMove(catalog, lineId, ply) {
  for (const opening of catalog.openings) {
    for (const line of opening.lines) {
      if (line.id !== lineId) continue;
      return { line, move: line.moves.find((candidate) => candidate.ply === ply) };
    }
  }
  return {};
}

/** Proof a move is legal, so a bad export cannot poison the notes file. */
function legalSan(fen, uci) {
  try {
    const chess = new Chess(fen);
    const played = chess.move({
      from: uci.slice(0, 2),
      to: uci.slice(2, 4),
      ...(uci[4] ? { promotion: uci[4] } : {}),
    });
    return { san: played?.san ?? null, fenAfter: chess.fen() };
  } catch {
    return { san: null, fenAfter: null };
  }
}

/**
 * Accept a single export file (from the Download button) or a directory of
 * submissions (from the Send log button). Records are merged, keeping the
 * highest repeat count for the same position and move, since the same mistake
 * can appear in several submissions.
 */
async function loadMistakes(target) {
  const resolved = path.resolve(target);
  const stat = await fs.stat(resolved);
  const files = stat.isDirectory()
    ? (await fs.readdir(resolved))
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => path.join(resolved, name))
    : [resolved];

  const merged = new Map();
  for (const file of files) {
    let parsed;
    try {
      parsed = JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      console.warn(`· skipping unreadable ${path.basename(file)}: ${error.message}`);
      continue;
    }
    const records = Array.isArray(parsed?.mistakes) ? parsed.mistakes : [];
    for (const record of records) {
      if (!record?.lineId || !record?.attemptUci || !Number.isInteger(record?.ply)) continue;
      const key = `${record.lineId}#${record.ply}:${String(record.attemptUci).toLowerCase()}`;
      const existing = merged.get(key);
      // Keep the record with the most plays, and the latest timestamp.
      if (!existing) {
        merged.set(key, { ...record, count: record.count ?? 1 });
        continue;
      }
      const latest = (record.lastSeenAt ?? '') > (existing.lastSeenAt ?? '') ? record : existing;
      merged.set(key, {
        ...latest,
        count: Math.max(existing.count ?? 1, record.count ?? 1),
      });
    }
  }

  return [...merged.values()]
    .sort((a, b) => String(b.lastSeenAt ?? '').localeCompare(String(a.lastSeenAt ?? '')))
    .slice(0, 200);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.file) {
    console.error('Usage: node scripts/enrich-mistakes.mjs <file-or-dir> [--llm] [--dry-run] [--limit=N]');
    process.exit(2);
  }
  // Credentials for --llm live in .env.local (gitignored) so the systemd-driven
  // upload pipeline can use them too, not just an interactive shell.
  await loadEnvLocal();

  const mistakes = (await loadMistakes(args.file)).slice(0, args.limit);
  if (mistakes.length === 0) {
    console.log('No mistakes in that input.');
    return;
  }

  const catalog = await loadCatalog();

  // Load or start the explanation file, so re-runs extend rather than replace.
  let existing = { version: 1, explanations: [] };
  try {
    existing = JSON.parse(await fs.readFile(OUT_FILE, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const known = new Set(
    (existing.explanations ?? []).map((entry) => `${entry.lineId}#${entry.ply}:${entry.uci}`),
  );

  const { js, dir } = await prepareEngine();
  const engine = createEngineProcess(js);
  activeEngine = engine.child;
  engine.send('uci');
  await engine.waitFor((line) => line.includes('uciok'), 20000);

  const added = [];
  const skipped = [];

  for (const mistake of mistakes) {
    const { move } = findMove(catalog, mistake.lineId, mistake.ply);
    if (!move) {
      skipped.push({ ...mistake, reason: 'position not found in the built catalog' });
      continue;
    }
    const key = `${mistake.lineId}#${mistake.ply}:${mistake.attemptUci}`;
    if (known.has(key)) {
      skipped.push({ ...mistake, reason: 'already explained' });
      continue;
    }
    if ((move.wrongMoves ?? []).some((wrong) => wrong.uci === mistake.attemptUci)) {
      skipped.push({ ...mistake, reason: 'a PGN note already covers this move' });
      continue;
    }

    const attempt = legalSan(mistake.fenBefore, mistake.attemptUci);
    if (!attempt.san || !attempt.fenAfter) {
      skipped.push({ ...mistake, reason: 'the attempted move is not legal in that position' });
      continue;
    }

    // Read the plans from the engine's continuations rather than comparing
    // scores: the numbers at this depth are noise and often favour the mistake.
    // Only two positions are analysed — the one the learner's move leads to and
    // the one the line's move leads to. The note never claims a move *caused* a
    // plan, so analysing the position before the move adds cost and no value.
    const learnerColour = mistake.fenBefore.split(' ')[1];
    const after = await evaluate(engine, attempt.fenAfter);
    const inLine = await evaluate(engine, move.fenAfter);
    const attemptPlan = readPlan(attempt.fenAfter, after.pv, learnerColour);
    const linePlan = readPlan(move.fenAfter, inLine.pv, learnerColour);
    // Would the engine play the repertoire move back immediately?
    const replySan = after.bestMove ? legalSan(attempt.fenAfter, after.bestMove).san : null;

    // Look a few moves ahead in each line and count material at the end. This is
    // the one forward-looking fact the notes carry, and it is counted, not
    // estimated: the ints are pieces left on the board.
    const attemptAhead = materialAhead(attempt.fenAfter, after.pv, 8);
    const lineAhead = materialAhead(move.fenAfter, inLine.pv, 8);
    // Material balances are White-relative; this turns the comparison into the
    // mover's favour so the note cannot express it the wrong way round.
    const moverSign = mistake.fenBefore.split(' ')[1] === 'w' ? 1 : -1;
    const material = {
      attemptEnd: attemptAhead.endBalance,
      lineEnd: lineAhead.endBalance,
      attemptMoves: attemptAhead.moves.join(' '),
      lineMoves: lineAhead.moves.join(' '),
      swing: lineAhead.endBalance - attemptAhead.endBalance,
      // Positive means the line's continuation is better for the player who moved.
      delta: (lineAhead.endBalance - attemptAhead.endBalance) * moverSign,
    };

    // Board facts for both moves: attacker/defender counts and what each move does.
    const attemptFacts = moveFacts(mistake.fenBefore, mistake.attemptUci);
    const lineFacts = moveFacts(move.fenBefore, move.uci);

    const { text: facts, verdict, concessions } = composeExplanation({
      attemptSan: attempt.san,
      expectedSan: mistake.expectedSan || move.san,
      attemptFacts,
      lineFacts,
      attemptPlan,
      linePlan,
      replyToAttempt: firstReply(attempt.fenAfter, after.pv),
      replyToLine: firstReply(move.fenAfter, inLine.pv),
      tryMove: replySan ? { san: replySan } : null,
      material,
    });

    let explanation = facts;
    let source = 'plan';
    // The prose rewrite is OFF by default. Given a short concession list the
    // model kept padding it with invented reasons — "weakens the king's
    // shelter", "fails to prevent a pawn advancing to d4" — which no word list
    // reliably catches. The deterministic concession sentences say the same
    // thing precisely, so they are what ships. Set LLM_PROSE=1 to try the
    // rewrite, which is still validated and still falls back.
    if (args.llm && process.env.LLM_PROSE === '1' && attemptFacts && lineFacts) {
      const replyA = firstReply(attempt.fenAfter, after.pv);
      const replyL = firstReply(move.fenAfter, inLine.pv);
      // Material is excluded from the sheet: the counted comparison is appended
      // by deterministic code, because the model keeps inverting it.
      const proseConcessions = concessions.filter((c) => c.type !== 'material');
      const materialConcession = concessions.find((c) => c.type === 'material');
      const factSheet = buildConcessionFactSheet({
        attemptSan: attempt.san,
        expectedSan: mistake.expectedSan || move.san,
        attemptFacts,
        lineFacts,
        concessions: proseConcessions,
      });
      const allowedSans = new Set([
        attempt.san,
        mistake.expectedSan || move.san,
        replyA?.san,
        replyL?.san,
        ...after.pv.slice(0, 4).map((u) => legalSan(attempt.fenAfter, u)?.san),
        ...inLine.pv.slice(0, 4).map((u) => legalSan(move.fenAfter, u)?.san),
      ].filter(Boolean));
      const allowedPieceSquares = pieceSquaresFor([mistake.fenBefore, attempt.fenAfter, move.fenAfter]);
      try {
        const drafted = await rewriteGrounded(factSheet, attempt.san, mistake.expectedSan || move.san);
        // The draft must carry the concessions it was given, or it has dropped
        // the point of the note.
        const required = [];
        for (const concession of proseConcessions) {
          if (concession.type === 'capture') required.push(concession.san);
          if (concession.type === 'hanging') required.push(`${concession.piece} on ${concession.square}`);
          if (concession.type === 'no-break') required.push(concession.breakSan);
        }
        const issues = validateGroundedNote(drafted, {
          sans: allowedSans,
          pieceSquares: allowedPieceSquares,
          attemptSan: attempt.san,
          material: 0,
          materialDelta: 0,
          required,
        });
        if (issues.length) {
          console.warn(`  rejected LLM note for ${attempt.san}: ${issues.join('; ')}`);
          if (process.env.LLM_DEBUG) console.warn(`    draft was: ${drafted}`);
        } else {
          explanation = materialConcession
            ? `${drafted} ${describeConcession(materialConcession, attempt.san, mistake.expectedSan || move.san)}`
            : drafted;
          source = 'plan+llm';
        }
      } catch (error) {
        console.warn(`  LLM unavailable (${error.message}); keeping the generated note.`);
      }
    }

    added.push({
      lineId: mistake.lineId,
      ply: mistake.ply,
      uci: mistake.attemptUci,
      san: attempt.san,
      explanation,
      source,
      verdict,
      // Kept for auditing what the note was built from.
      material: { attemptEnd: material.attemptEnd, lineEnd: material.lineEnd, swing: material.swing },
      // The two plans, kept for inspection: they are what the note is built from.
      plan: {
        afterMistake: attemptPlan.own.map((m) => m.san),
        inLine: linePlan.own.map((m) => m.san),
      },
      seen: mistake.count ?? 1,
    });
    console.log(`+ ${mistake.lineName} ply ${mistake.ply}: ${attempt.san} (plan-based note)`);
  }

  engine.child.kill();
  await fs.rm(dir, { recursive: true, force: true });

  for (const skip of skipped) {
    console.log(`· skipped ${skip.lineName ?? skip.lineId} ply ${skip.ply}: ${skip.reason}`);
  }

  if (added.length === 0) {
    console.log('Nothing new to write.');
    return;
  }

  const merged = {
    version: 1,
    explanations: [...(existing.explanations ?? []), ...added],
  };

  if (args.dryRun) {
    console.log(`\nDry run — would write ${added.length} explanation(s):`);
    console.log(JSON.stringify(added, null, 2));
    return;
  }

  await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
  await fs.writeFile(OUT_FILE, `${JSON.stringify(merged, null, 2)}\n`, 'utf8');
  console.log(`\nWrote ${added.length} explanation(s) to ${path.relative(ROOT, OUT_FILE)}.`);
  console.log('Now run: npm run build && sudo systemctl restart chessopenings');
}

/** Tracks the running engine so a failure can never leave it holding the loop open. */
let activeEngine = null;

main().catch((error) => {
  console.error(`enrich-mistakes failed: ${error.message}`);
  if (process.env.ENRICH_DEBUG) console.error(error.stack);
  // A spawned engine keeps the event loop alive: without this the process sits
  // idle forever after an error instead of exiting, which silently wedged the
  // upload → enrich → rebuild pipeline.
  try {
    activeEngine?.kill('SIGKILL');
  } catch {
    /* already gone */
  }
  process.exit(1);
});
