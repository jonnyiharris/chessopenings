import type { Line, MoveRecord, Side } from '../data/types';

/**
 * A move tree built from an opening's lines.
 *
 * The lines share long prefixes, so walking them one at a time replays the same
 * opening moves repeatedly. This merges them: the shared trunk is walked once,
 * and where the lines split the walk takes one branch.
 *
 * Splits are handled differently depending on whose turn it is:
 *   - learner's turn: every option is a legitimate answer, so all are accepted
 *     and the walk follows whichever was played;
 *   - opponent's turn: nobody is being tested, so one option is picked at
 *     random (seeded, so tests are deterministic).
 */

export interface BranchEdge {
  uci: string;
  san: string;
  record: MoveRecord;
  child: BranchNode;
}

export interface BranchNode {
  fen: string;
  side: Side;
  options: Map<string, BranchEdge>;
  lineIds: Set<string>;
}

function opposite(side: Side): Side {
  return side === 'w' ? 'b' : 'w';
}

export function buildBranchTree(lines: Line[]): BranchNode {
  const firstLine = lines[0];
  const rootFen = firstLine?.moves[0]?.fenBefore ?? '';
  const root: BranchNode = {
    fen: rootFen,
    side: 'w',
    options: new Map(),
    lineIds: new Set(),
  };

  for (const line of lines) {
    let node = root;
    node.lineIds.add(line.id);
    for (const move of line.moves) {
      let edge = node.options.get(move.uci);
      if (!edge) {
        const child: BranchNode = {
          fen: move.fenAfter,
          side: opposite(move.side),
          options: new Map(),
          lineIds: new Set(),
        };
        edge = { uci: move.uci, san: move.san, record: move, child };
        node.options.set(move.uci, edge);
      } else {
        const existingNotes = edge.record.explanation?.length ?? 0;
        const newNotes = move.explanation?.length ?? 0;
        if (newNotes > existingNotes) edge.record = move;
      }
      edge.child.lineIds.add(line.id);
      node = edge.child;
    }
  }
  return root;
}

/** Node reached by playing `moves` from the root, or null if the path left the tree. */
export function nodeAt(root: BranchNode, moves: MoveRecord[]): BranchNode | null {
  let node = root;
  for (const move of moves) {
    const edge = node.options.get(move.uci);
    if (!edge) return null;
    node = edge.child;
  }
  return node;
}

/** Continuations at a node, in insertion order. */
export function optionsAt(node: BranchNode): BranchEdge[] {
  return [...node.options.values()];
}

/** The edge matching a played move, or null when it is not in the repertoire. */
export function edgeForMove(node: BranchNode, uci: string): BranchEdge | null {
  return node.options.get(uci.toLowerCase()) ?? null;
}

/** Deterministic generator so a seeded walk replays identically. */
export function makeRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return ((state >>> 0) % 100000) / 100000;
  };
}

/** Pick one continuation at random. Only used where the opponent moves. */
export function pickBranch(node: BranchNode, rng: () => number): BranchEdge | null {
  const options = optionsAt(node);
  if (options.length === 0) return null;
  const index = Math.floor(rng() * options.length) % options.length;
  return options[index];
}
