import { Chess } from 'chess.js';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const OPENINGS_DIR = path.join(ROOT, 'data', 'openings');
const GENERATED_FILE = path.join(ROOT, 'src', 'data', 'openings.generated.json');

/**
 * Parse a PGN containing a single mainline. Curly-brace comments attach to the
 * move immediately before them. Variations are deliberately rejected: each
 * line should live in its own PGN file.
 */
export function parsePgn(text) {
  const headers = {};
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const movetextLines = [];

  for (const line of lines) {
    const headerMatch = line.match(/^\[(\w+)\s+"((?:[^"\\]|\\.)*)"\]\s*$/);
    if (headerMatch) {
      headers[headerMatch[1]] = headerMatch[2].replace(/\\"/g, '"').replace(/\\\\/g, '\\');
    } else {
      movetextLines.push(line);
    }
  }

  const movetext = movetextLines.join('\n');
  const tokens = [];
  let buffer = '';
  let i = 0;

  const flushBuffer = () => {
    const raw = buffer.trim();
    buffer = '';
    if (!raw) return;

    // Allow compact move numbers such as "1.e4" or "1...e5".
    const cleaned = raw.replace(/^\d+\.(?:\.\.)?/, '');
    if (!cleaned) return;
    if (/^(1-0|0-1|1\/2-1\/2|\*)$/.test(cleaned)) return;
    if (/^\$\d+$/.test(cleaned)) return;
    if (/^\.+$/.test(cleaned)) return;
    if (/^[0-9]+\.?$/.test(cleaned)) return;

    tokens.push({ san: cleaned, comment: '' });
  };

  const appendComment = (comment) => {
    if (tokens.length === 0) return;
    const previous = tokens[tokens.length - 1];
    const cleaned = comment.replace(/\s+/g, ' ').trim();
    if (!cleaned) return;
    previous.comment = previous.comment ? `${previous.comment} ${cleaned}` : cleaned;
  };

  while (i < movetext.length) {
    const ch = movetext[i];

    if (ch === '{') {
      flushBuffer();
      let depth = 1;
      let j = i + 1;
      let comment = '';
      while (j < movetext.length && depth > 0) {
        if (movetext[j] === '{') depth += 1;
        else if (movetext[j] === '}') depth -= 1;
        if (depth > 0) comment += movetext[j];
        j += 1;
      }
      if (depth !== 0) {
        throw new Error('Unclosed PGN comment ({ without matching }).');
      }
      appendComment(comment);
      i = j;
      continue;
    }

    if (ch === ';') {
      flushBuffer();
      while (i < movetext.length && movetext[i] !== '\n') i += 1;
      continue;
    }

    if (ch === '(' || ch === ')') {
      throw new Error('PGN variations are not supported; put each line in its own PGN file.');
    }

    if (/\s/.test(ch)) {
      flushBuffer();
      i += 1;
      continue;
    }

    buffer += ch;
    i += 1;
  }
  flushBuffer();

  if (tokens.length === 0) {
    throw new Error('PGN contains no moves.');
  }

  return { headers, tokens };
}

/**
 * Split a PGN move comment into its main explanation and optional common
 * wrong-move notes, written as:
 *   Main explanation. | Wrong e2e3: why it fails. | Wrong g1f3: why it fails.
 */
export function splitMoveComment(comment) {
  const segments = comment
    .split(/\s+\|\s+/)
    .map((segment) => segment.trim())
    .filter(Boolean);
  const [explanation = '', ...wrongSegments] = segments;
  const wrongNotes = wrongSegments.map((segment) => {
    const match = segment.match(/^(?:wrong|mistake)\s+([^\s:]+)\s*:\s*(.+)$/i);
    if (!match) {
      throw new Error(
        `Malformed wrong-move note "${segment}". Use "Wrong <uci or san>: explanation".`,
      );
    }
    return { move: match[1], explanation: match[2].trim() };
  });
  return { explanation, wrongNotes };
}

/**
 * Convert a parsed PGN line into generated MoveRecords, validating every SAN
 * move with chess.js and requiring an explanation for every move.
 */
export function convertPgnLine(text, { lineId, openingId, fallbackName = lineId }) {
  const { headers, tokens } = parsePgn(text);
  const chess = new Chess();
  const moves = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    const fenBefore = chess.fen();
    const side = fenBefore.split(' ')[1];

    let move;
    try {
      move = chess.move(token.san);
    } catch {
      throw new Error(
        `Illegal move "${token.san}" at ply ${index + 1} in ${lineId}.`,
      );
    }
    if (!move) {
      throw new Error(`Could not play "${token.san}" at ply ${index + 1} in ${lineId}.`);
    }
    const correctUci = `${move.from}${move.to}${move.promotion ?? ''}`;

    let parsedComment;
    try {
      parsedComment = splitMoveComment(token.comment);
    } catch (error) {
      throw new Error(`${error.message} at ply ${index + 1} in ${lineId}.`);
    }
    const { explanation, wrongNotes } = parsedComment;
    if (!explanation) {
      throw new Error(
        `Missing move explanation at ply ${index + 1} (${token.san}) in ${lineId}. ` +
          'Add a PGN comment immediately after the move.',
      );
    }

    const wrongMoves = [];
    const seenWrongUci = new Set();
    for (const note of wrongNotes) {
      const probe = new Chess(fenBefore);
      let played;
      try {
        if (/^[a-h][1-8][a-h][1-8][qrbn]?$/i.test(note.move)) {
          const uci = note.move.toLowerCase();
          played = probe.move({
            from: uci.slice(0, 2),
            to: uci.slice(2, 4),
            ...(uci[4] ? { promotion: uci[4] } : {}),
          });
        } else {
          played = probe.move(note.move);
        }
      } catch {
        played = null;
      }
      if (!played) {
        throw new Error(
          `Illegal wrong move "${note.move}" at ply ${index + 1} in ${lineId}.`,
        );
      }
      const wrongUci = `${played.from}${played.to}${played.promotion ?? ''}`;
      if (wrongUci === correctUci) {
        throw new Error(
          `Wrong move "${note.move}" at ply ${index + 1} in ${lineId} matches the correct move.`,
        );
      }
      if (seenWrongUci.has(wrongUci)) {
        throw new Error(
          `Duplicate wrong move "${note.move}" at ply ${index + 1} in ${lineId}.`,
        );
      }
      seenWrongUci.add(wrongUci);
      wrongMoves.push({ uci: wrongUci, san: played.san, explanation: note.explanation });
    }

    moves.push({
      ply: index + 1,
      side,
      san: move.san,
      uci: correctUci,
      fenBefore,
      fenAfter: chess.fen(),
      explanation,
      ...(wrongMoves.length > 0 ? { wrongMoves } : {}),
    });
  }

  if (moves.length < 2) {
    throw new Error(`${lineId} must contain at least two moves.`);
  }

  const learnerColor = (headers.LearnerColor ?? 'white').toLowerCase();
  if (learnerColor !== 'white' && learnerColor !== 'black') {
    throw new Error(`LearnerColor must be "white" or "black" in ${lineId}.`);
  }

  return {
    id: lineId,
    openingId,
    name: headers.Line || headers.Variation || fallbackName,
    description:
      headers.Description ||
      `A ${moves.length}-ply opening line. Walk it to learn the plans behind the moves.`,
    learnerColor,
    ...(headers.Source ? { source: headers.Source } : {}),
    moves,
  };
}

/**
 * Merge explanations written after the fact (from observed mistakes) into the
 * generated catalog. These live in data/mistake-explanations.json rather than
 * in the PGN comments so that real-player evidence can be added without
 * rewriting the annotated PGNs.
 *
 * Entry shape: { lineId, ply, uci, san?, explanation, source? }
 * Every entry is validated against the compiled line, so a typo fails the build
 * instead of silently shipping a note attached to the wrong move.
 */
export function applyMistakeExplanations(openings, catalog) {
  const entries = catalog?.explanations ?? [];
  if (!Array.isArray(entries)) {
    throw new Error('mistake-explanations.json must have an "explanations" array.');
  }

  const linesById = new Map();
  for (const opening of openings) {
    for (const line of opening.lines) linesById.set(line.id, line);
  }

  const applied = [];
  for (const [index, entry] of entries.entries()) {
    const where = `mistake-explanations.json[${index}]`;
    if (!entry || typeof entry !== 'object') throw new Error(`${where} must be an object.`);
    const { lineId, ply, uci, explanation } = entry;
    if (typeof lineId !== 'string') throw new Error(`${where} needs a lineId string.`);
    if (!Number.isInteger(ply) || ply < 1) throw new Error(`${where} needs a positive integer ply.`);
    if (typeof uci !== 'string' || !/^[a-h][1-8][a-h][1-8][qrbn]?$/.test(uci)) {
      throw new Error(`${where} needs a UCI move like e2e4.`);
    }
    if (typeof explanation !== 'string' || explanation.trim().length < 10) {
      throw new Error(`${where} needs an explanation of at least 10 characters.`);
    }

    const line = linesById.get(lineId);
    if (!line) throw new Error(`${where} references unknown line "${lineId}".`);
    const move = line.moves.find((candidate) => candidate.ply === ply);
    if (!move) throw new Error(`${where} references ply ${ply}, which ${lineId} does not have.`);

    // The move must be legal in the position and must not be the correct move.
    let played;
    try {
      const chess = new Chess(move.fenBefore);
      played = chess.move({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        ...(uci[4] ? { promotion: uci[4] } : {}),
      });
    } catch {
      played = null;
    }
    if (!played) {
      throw new Error(`${where}: "${uci}" is not legal at ply ${ply} of ${lineId}.`);
    }
    if (played.from + played.to + (played.promotion ?? '') === move.uci) {
      throw new Error(`${where}: "${uci}" is the correct move for ply ${ply} of ${lineId}.`);
    }

    const wrongMoves = move.wrongMoves ?? [];
    const existing = wrongMoves.find((wrong) => wrong.uci === uci);
    if (existing) {
      // A PGN note already covers this move: keep the authored one.
      applied.push({ lineId, ply, uci, status: 'already-documented' });
      continue;
    }
    // `verdict` travels with the note so the app can label it honestly: a move
    // that keeps the same plan is a departure from the line, not a mistake, and
    // must not be shown under a "why this falls short" heading.
    const verdict = entry.verdict === 'leaves-line' ? 'leaves-line' : 'falls-short';
    move.wrongMoves = [...wrongMoves, { uci, san: played.san, explanation: explanation.trim(), verdict }];
    applied.push({ lineId, ply, uci, status: 'added' });
  }

  return applied;
}

/**
 * Load and validate all openings below data/openings. Each opening directory
 * contains opening.json plus one PGN per line.
 */
export async function loadCatalog(rootDir = ROOT) {
  const openingsRoot = path.join(rootDir, 'data', 'openings');
  let entries;
  try {
    entries = await fs.readdir(openingsRoot, { withFileTypes: true });
  } catch (error) {
    throw new Error(`Could not read openings directory ${openingsRoot}: ${error.message}`);
  }

  const openingDirs = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  const openings = [];
  const cards = [];
  const seenLineIds = new Set();

  for (const dirName of openingDirs) {
    const openingDir = path.join(openingsRoot, dirName);
    const catalogPath = path.join(openingDir, 'opening.json');
    let metadata;
    try {
      metadata = JSON.parse(await fs.readFile(catalogPath, 'utf8'));
    } catch (error) {
      throw new Error(`Could not load ${catalogPath}: ${error.message}`);
    }

    if (!metadata.id || !metadata.name) {
      throw new Error(`opening.json in ${dirName} must include id and name.`);
    }
    if (metadata.id !== dirName) {
      throw new Error(`Opening id "${metadata.id}" must match its directory "${dirName}".`);
    }

    const fileNames = (await fs.readdir(openingDir))
      .filter((name) => name.endsWith('.pgn'))
      .sort();
    if (fileNames.length === 0) {
      throw new Error(`Opening "${metadata.name}" has no PGN lines.`);
    }

    const lines = [];
    for (const fileName of fileNames) {
      const lineSlug = fileName.replace(/\.pgn$/, '');
      const lineId = `${metadata.id}/${lineSlug}`;
      if (seenLineIds.has(lineId)) throw new Error(`Duplicate line id ${lineId}.`);
      seenLineIds.add(lineId);

      const sourceText = await fs.readFile(path.join(openingDir, fileName), 'utf8');
      const line = convertPgnLine(sourceText, {
        lineId,
        openingId: metadata.id,
        fallbackName: lineSlug,
      });
      lines.push(line);

      for (const move of line.moves) {
        cards.push({
          id: `${line.id}#${move.ply}`,
          openingId: metadata.id,
          lineId: line.id,
          lineName: line.name,
          ply: move.ply,
          side: move.side,
          san: move.san,
          uci: move.uci,
          fenBefore: move.fenBefore,
          fenAfter: move.fenAfter,
          explanation: move.explanation,
          ...(move.wrongMoves ? { wrongMoves: move.wrongMoves } : {}),
        });
      }
    }

    openings.push({
      id: metadata.id,
      name: metadata.name,
      description: metadata.description ?? '',
      lines,
    });
  }

  if (openings.length === 0) {
    throw new Error('No openings found in data/openings.');
  }

  // Notes written for real observed mistakes are merged last, so they are
  // validated against the fully compiled catalog.
  const explanationsPath = path.join(rootDir, 'data', 'mistake-explanations.json');
  let explanationCatalog = null;
  try {
    explanationCatalog = JSON.parse(await fs.readFile(explanationsPath, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw new Error(`Could not load ${explanationsPath}: ${error.message}`);
    }
  }
  if (explanationCatalog) {
    applyMistakeExplanations(openings, explanationCatalog);
    // Cards are built from move.wrongMoves, so refresh them after the merge.
    for (const card of cards) {
      const line = openings
        .flatMap((opening) => opening.lines)
        .find((candidate) => candidate.id === card.lineId);
      const move = line?.moves.find((candidate) => candidate.ply === card.ply);
      if (move?.wrongMoves && move.wrongMoves.length > 0) {
        card.wrongMoves = move.wrongMoves;
      } else {
        delete card.wrongMoves;
      }
    }
  }

  return { openings, cards };
}

export async function writeGenerated(outputFile = GENERATED_FILE, rootDir = ROOT) {
  const data = await loadCatalog(rootDir);
  await fs.mkdir(path.dirname(outputFile), { recursive: true });
  await fs.writeFile(outputFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return data;
}

const isMain = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isMain) {
  writeGenerated()
    .then((data) => {
      const lineCount = data.openings.reduce((count, opening) => count + opening.lines.length, 0);
      console.log(
        `Generated ${data.openings.length} openings, ${lineCount} lines, ${data.cards.length} review cards.`,
      );
    })
    .catch((error) => {
      console.error(`Opening data error: ${error.message}`);
      process.exitCode = 1;
    });
}
