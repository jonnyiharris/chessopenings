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

const DEPTH = Number(process.env.ENRICH_DEPTH ?? 12);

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

  return { child, send, waitFor, lines };
}

/** Evaluate a position; returns centipawns from White's point of view. */
async function evaluate(engine, fen) {
  const startedAt = engine.lines.length;
  engine.send(`position fen ${fen}`);
  engine.send(`go depth ${DEPTH}`);
  const { index } = await engine.waitFor((line) => line.startsWith('bestmove'), 60000, startedAt);

  const produced = engine.lines.slice(startedAt, index);
  const scoreLine = [...produced].reverse().find((line) => /score (cp|mate)/.test(line)) ?? '';
  const mate = /score mate (-?\d+)/.exec(scoreLine);
  const cp = /score cp (-?\d+)/.exec(scoreLine);
  const bestMove = /^bestmove\s+(\S+)/.exec(engine.lines[index])?.[1] ?? null;

  const sideToMove = fen.split(' ')[1];
  const sign = sideToMove === 'b' ? -1 : 1;
  if (mate) {
    const moves = Number(mate[1]);
    // Mate scores stay ordered, and are clearly decisive.
    const magnitude = 10000 - Math.min(Math.abs(moves), 50) * 10;
    return { cp: (moves > 0 ? magnitude : -magnitude) * sign, mateToMove: moves * sign, bestMove };
  }
  return { cp: cp ? Number(cp[1]) * sign : 0, mateToMove: null, bestMove };
}

function formatPawns(cp) {
  const pawns = cp / 100;
  if (Math.abs(pawns) < 0.05) return 'level';
  return `${pawns > 0 ? '+' : '−'}${Math.abs(pawns).toFixed(2)}`;
}

function verdictFor(lossPawns) {
  if (lossPawns >= 2.0) return 'This loses real material or walks into a forced concession';
  if (lossPawns >= 0.9) return 'This is a genuine mistake, not just a different plan';
  if (lossPawns >= 0.3) return 'This is an inaccuracy — playable, but it concedes ground';
  return 'Strictly speaking this is not a mistake';
}

/**
 * Build the note from engine facts only: no invented positional claims.
 */
function composeExplanation({ attemptSan, expectedSan, lossPawns, bestCp, attemptCp, replySan }) {
  const opening = verdictFor(lossPawns);
  const tail =
    lossPawns < 0.3
      ? ` — the line still wants ${expectedSan}, so this is about learning the repertoire rather than avoiding a bad move.`
      : '.';
  const reply = replySan ? ` The best reply is ${replySan}.` : '';
  return (
    `${attemptSan} gives up about ${lossPawns.toFixed(1)} pawns compared with ${expectedSan}: ` +
    `the position is ${formatPawns(bestCp)} before the move and ${formatPawns(attemptCp)} after it. ` +
    `${opening}${tail}${reply}`
  ).replace(/\s+\./g, '.');
}

/** Optional: hand the engine facts to a local model so they read like prose. */
async function rewriteWithLlm(facts, attemptSan, expectedSan) {
  const baseUrl = process.env.LLM_BASE_URL ?? 'http://127.0.0.1:11434/v1';
  const model = process.env.LLM_MODEL ?? 'llama3.2:3b';
  const prompt =
    `Facts: ${facts}\nThe move played was ${attemptSan}; the repertoire move is ${expectedSan}.`;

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
            'at most two sentences, no preamble, no meta-commentary, no quotation marks. ' +
            'Keep every number and move name exactly as given. Never invent a chess claim ' +
            'that is not in the facts.',
        },
        { role: 'user', content: prompt },
      ],
      temperature: 0.2,
      max_tokens: 120,
    }),
    signal: AbortSignal.timeout(Number(process.env.LLM_TIMEOUT_MS ?? 240000)),
  });
  if (!response.ok) throw new Error(`LLM responded ${response.status}`);
  const payload = await response.json();
  const raw = payload.choices?.[0]?.message?.content?.trim();
  if (!raw) throw new Error('LLM returned no content');

  const text = cleanLlmOutput(raw);
  // Grounding guard: a rewrite that loses the numbers or rambles is worse than
  // the engine's own wording, so reject it and let the caller keep the facts.
  if (text.length < 20 || text.length > 400) throw new Error('LLM output length out of range');
  if (!/pawn/.test(text)) throw new Error('LLM dropped the pawn comparison');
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

    // Best available evaluation here, versus the evaluation after their move.
    const best = await evaluate(engine, mistake.fenBefore);
    const after = await evaluate(engine, attempt.fenAfter);
    const learnerIsWhite = mistake.fenBefore.split(' ')[1] === 'w';
    const sign = learnerIsWhite ? 1 : -1;
    const lossPawns = Math.max(0, ((best.cp - after.cp) * sign) / 100);
    // The engine speaks UCI; show the reply as SAN like the rest of the app.
    const replySan = after.bestMove ? legalSan(attempt.fenAfter, after.bestMove).san : null;

    const facts = composeExplanation({
      attemptSan: attempt.san,
      expectedSan: mistake.expectedSan || move.san,
      lossPawns,
      bestCp: best.cp,
      attemptCp: after.cp,
      replySan,
    });

    let explanation = facts;
    let source = 'engine';
    if (args.llm) {
      try {
        explanation = await rewriteWithLlm(facts, attempt.san, mistake.expectedSan || move.san);
        source = 'engine+llm';
      } catch (error) {
        console.warn(`  LLM rewrite failed (${error.message}); keeping engine facts.`);
      }
    }

    added.push({
      lineId: mistake.lineId,
      ply: mistake.ply,
      uci: mistake.attemptUci,
      san: attempt.san,
      explanation,
      source,
      lossPawns: Number(lossPawns.toFixed(2)),
      seen: mistake.count ?? 1,
    });
    console.log(`+ ${mistake.lineName} ply ${mistake.ply}: ${attempt.san} (−${lossPawns.toFixed(1)} pawns)`);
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
