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
  const centralPushes = ownPlies.filter((move) => move.piece === 'p' && CENTRE_SQUARES.has(move.to));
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

/**
 * Build the note from measured facts about the two plans.
 *
 * Deliberately plan-shaped, not score-shaped: the engine's score at this depth
 * often prefers the very sideline it is meant to condemn, so quoting it teaches
 * nothing and can even mislead. What is reliable is what the continuation does.
 */
function composeExplanation({ attemptSan, expectedSan, attemptPlan, linePlan, tryMove, moveNumber }) {
  const sentences = [];

  // 1. The repertoire move's point, named by the plan it unlocks.
  const lineCentral = linePlan.firstCentralPush;
  if (lineCentral) {
    sentences.push(
      `${expectedSan} is what gives this opening its shape: it prepares ${lineCentral.san}, and every plan in the line follows from that.`,
    );
  }

  // 2. What the learner ends up doing instead — described as a plan, not a list.
  const attemptSequence = attemptPlan.own.slice(0, 4).map((move) => move.san);
  const attemptCentral = attemptPlan.firstCentralPush;
  const stillReachesLineMove = attemptSequence.includes(expectedSan);

  if (stillReachesLineMove) {
    sentences.push(
      `Play ${attemptSan} and you can still get ${expectedSan} in, but it has to come later and after the opponent has already chosen their setup, so you are reacting rather than following the line.`,
    );
  } else if (attemptCentral && lineCentral && attemptCentral.san !== lineCentral.san) {
    sentences.push(
      `Play ${attemptSan} and you steer the game towards ${attemptCentral.san} as your break instead, which is a different opening from the one you were practising.`,
    );
  } else if (attemptCentral) {
    sentences.push(
      `Play ${attemptSan} and you can still reach ${attemptCentral.san}, but it arrives later and after the opponent has had a free say in the centre.`,
    );
  } else if (attemptSequence.length) {
    sentences.push(
      `Play ${attemptSan} and no central pawn break appears at all in the plan that follows — ${attemptSequence.join(', ')} is all the centre you get, which is the real cost of the move rather than any evaluation number.`,
    );
  }

  // 3. Wasted tempo: the sharpest concrete point when the engine wants it back.
  if (tryMove && tryMove.san === expectedSan) {
    sentences.push(
      `The engine plays ${expectedSan} almost at once regardless, so ${attemptSan} has simply given the opponent a free move.`,
    );
  }

  // 4. Development, only when the gap is stark enough to describe.
  if (attemptPlan.developingMoves.length === 0 && linePlan.developingMoves.length > 1) {
    sentences.push(
      `Nothing gets developed in the continuation either, whereas the line reaches ${linePlan.developingMoves
        .slice(0, 3)
        .map((move) => move.san)
        .join(', ')}.`,
    );
  }

  if (linePlan.castled && !attemptPlan.castled) {
    sentences.push(`The line's version gets the king castled within the same span; this one never gets that far.`);
  }

  return sentences.join(' ');
}

/** Optional: hand the plan facts to a local model so they read like prose. */
async function rewriteWithLlm(facts, attemptSan, expectedSan) {
  const baseUrl = process.env.LLM_BASE_URL ?? 'http://127.0.0.1:11434/v1';
  const model = process.env.LLM_MODEL ?? 'llama3.2:3b';
  const prompt = `Facts: ${facts}\nThe move played was ${attemptSan}; the repertoire move is ${expectedSan}.`;

  const response = await fetch(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(process.env.LLM_API_KEY ? { authorization: `Bearer ${process.env.LLM_API_KEY}` } : {}),
    },
    body: JSON.stringify({
      model,
      messages: [
        {
          role: 'system',
          content:
            'You write terse chess study notes for a club player. Reply with the note text only: ' +
            'at most three sentences, no preamble, no meta-commentary, no quotation marks. ' +
            'Use only the facts given — never introduce an evaluation number, a variation, or a ' +
            'positional claim that is not already in them. Keep every move name exactly as written.',
        },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
      max_tokens: 180,
    }),
    signal: AbortSignal.timeout(Number(process.env.LLM_TIMEOUT_MS ?? 240000)),
  });
  if (!response.ok) throw new Error(`LLM responded ${response.status}`);
  const payload = await response.json();
  const raw = payload.choices?.[0]?.message?.content?.trim();
  if (!raw) throw new Error('LLM returned no content');

  const text = cleanLlmOutput(raw);
  // Grounding guards: a rewrite that drops a move name or invents a score is
  // worse than the generated note, so reject it and keep the facts.
  if (text.length < 40 || text.length > 500) throw new Error('LLM output length out of range');
  if (!text.includes(expectedSan)) throw new Error('LLM dropped the repertoire move');
  if (!text.includes(attemptSan)) throw new Error('LLM dropped the played move');
  if (/[+\u2212]\d+\.\d\d|centipawn|pawns? (up|down|behind)/.test(text)) {
    throw new Error('LLM reintroduced score-based language');
  }
  return text;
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

  const mistakes = await loadMistakes(args.file);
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

    // Read both plans from the engine's continuations rather than comparing
    // scores: the numbers at this depth are noise and often favour the mistake.
    const after = await evaluate(engine, attempt.fenAfter);
    const inLine = await evaluate(engine, move.fenAfter);
    // readPlan picks out the moves belonging to `ownColour` from the variation,
    // skipping the opponent's replies. That is the learner.
    const learnerColour = mistake.fenBefore.split(' ')[1];
    const attemptPlan = readPlan(attempt.fenAfter, after.pv, learnerColour);
    const linePlan = readPlan(move.fenAfter, inLine.pv, learnerColour);
    // Would the engine play the repertoire move back immediately?
    const replySan = after.bestMove ? legalSan(attempt.fenAfter, after.bestMove).san : null;

    const facts = composeExplanation({
      attemptSan: attempt.san,
      expectedSan: mistake.expectedSan || move.san,
      attemptPlan,
      linePlan,
      tryMove: replySan ? { san: replySan } : null,
      moveNumber: Math.ceil(mistake.ply / 2),
    });

    let explanation = facts;
    let source = 'plan';
    if (args.llm) {
      try {
        explanation = await rewriteWithLlm(facts, attempt.san, mistake.expectedSan || move.san);
        source = 'plan+llm';
      } catch (error) {
        console.warn(`  LLM rewrite failed (${error.message}); keeping the generated note.`);
      }
    }

    added.push({
      lineId: mistake.lineId,
      ply: mistake.ply,
      uci: mistake.attemptUci,
      san: attempt.san,
      explanation,
      source,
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

main().catch((error) => {
  console.error(`enrich-mistakes failed: ${error.message}`);
  process.exitCode = 1;
});
