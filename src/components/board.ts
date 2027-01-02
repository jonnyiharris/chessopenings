import { Chess, type Piece, type Square } from 'chess.js';
import type { Color } from '../data/types';

const FILES = ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'] as const;
const RANKS = ['1', '2', '3', '4', '5', '6', '7', '8'] as const;

const PIECE_SYMBOLS: Record<string, string> = {
  wk: '♚',
  wq: '♛',
  wr: '♜',
  wb: '♝',
  wn: '♞',
  wp: '♟',
  bk: '♚',
  bq: '♛',
  br: '♜',
  bb: '♝',
  bn: '♞',
  bp: '♟',
};

const PIECE_NAMES: Record<string, string> = {
  k: 'king',
  q: 'queen',
  r: 'rook',
  b: 'bishop',
  n: 'knight',
  p: 'pawn',
};

export interface BoardOptions {
  fen: string;
  orientation: Color;
  interactive: boolean;
  highlightUci?: string | null;
  /**
   * How to colour `highlightUci`: the move the line wants, the wrong move the
   * learner actually played (drawn as a problem to fix), or the move the
   * opponent has just played.
   */
  highlightVariant?: 'expected' | 'mistake' | 'last-move';
  commentSquares?: string[];
  onMove: (uci: string) => void;
}

function pieceKey(piece: Piece): string {
  return `${piece.color}${piece.type}`;
}

export function mountBoard(container: HTMLElement, options: BoardOptions): void {
  const chess = new Chess(options.fen);
  const darkSquares = options.orientation === 'white';
  const files = darkSquares ? FILES : ([...FILES].reverse() as unknown as typeof FILES);
  const ranks = darkSquares ? ([...RANKS].reverse() as unknown as typeof RANKS) : RANKS;

  let selected: Square | null = null;
  let legalTargets: Square[] = [];
  let pendingPromotion: { from: Square; to: Square } | null = null;

  const highlightFrom = options.highlightUci?.slice(0, 2) ?? null;
  const highlightTo = options.highlightUci?.slice(2, 4) ?? null;
  const highlightTone =
    options.highlightVariant === 'mistake'
      ? 'mistake'
      : options.highlightVariant === 'last-move'
        ? 'last-move'
        : 'expected';
  const commentSquares = new Set(
    (options.commentSquares ?? []).filter((square) => /^[a-h][1-8]$/.test(square)),
  );

  container.innerHTML = '';
  container.classList.add('board-root');

  const grid = document.createElement('div');
  grid.className = 'board-grid';
  grid.setAttribute('role', 'group');
  grid.setAttribute('aria-label', `Chess board, ${options.orientation} at the bottom`);

  const promotionPanel = document.createElement('div');
  promotionPanel.className = 'promotion-panel';
  promotionPanel.hidden = true;
  promotionPanel.setAttribute('role', 'group');
  promotionPanel.setAttribute('aria-label', 'Choose promotion piece');

  container.append(grid, promotionPanel);

  function legalMovesFrom(square: Square) {
    return chess.moves({ square, verbose: true });
  }

  function handleSquareClick(square: Square): void {
    if (!options.interactive) return;

    if (selected) {
      const candidates = legalMovesFrom(selected).filter((move) => move.to === square);
      if (candidates.length > 0) {
        const from = selected;
        if (candidates.some((move) => move.promotion)) {
          pendingPromotion = { from, to: square };
          renderPromotion();
          return;
        }
        selected = null;
        legalTargets = [];
        options.onMove(`${from}${square}`);
        return;
      }
    }

    const piece = chess.get(square);
    if (piece && piece.color === chess.turn()) {
      selected = square;
      legalTargets = legalMovesFrom(square).map((move) => move.to);
    } else {
      selected = null;
      legalTargets = [];
    }
    renderGrid();
  }

  function renderGrid(): void {
    const activeTurn = chess.turn();
    const activeColor: Color = activeTurn === 'w' ? 'white' : 'black';
    grid.innerHTML = '';

    for (const rank of ranks) {
      for (const file of files) {
        const square = `${file}${rank}` as Square;
        const piece = chess.get(square);
        const isLight = (FILES.indexOf(file) + Number(rank)) % 2 === 0;
        const isCommentRef = commentSquares.has(square);
        const commentRefSide = isCommentRef ? (piece ? (piece.color === 'w' ? 'white' : 'black') : 'empty') : null;

        const button = document.createElement('button');
        button.type = 'button';
        button.className = `square ${isLight ? 'square-light' : 'square-dark'}`;
        button.dataset.square = square;
        button.disabled = !options.interactive;
        button.setAttribute(
          'aria-label',
          `${square} ${piece ? `${piece.color === 'w' ? 'white' : 'black'} ${PIECE_NAMES[piece.type]}` : 'empty'}${isCommentRef ? `, mentioned in comment${commentRefSide && commentRefSide !== 'empty' ? ` (${commentRefSide} piece)` : ''}` : ''}`,
        );
        if (selected === square) button.classList.add('is-selected');
        if (legalTargets.includes(square)) button.classList.add('is-legal');
        if (highlightFrom === square) button.classList.add('is-highlight-from', `is-highlight-${highlightTone}`);
        if (highlightTo === square) button.classList.add('is-highlight-to', `is-highlight-${highlightTone}`);
        if (commentRefSide) {
          button.classList.add('is-comment-ref', `is-comment-ref--${commentRefSide}`);
          button.title = commentRefSide === 'empty'
            ? `${square} is mentioned in the comment`
            : `${square} is mentioned in the comment (${commentRefSide} piece)`;
        }
        if (selected === square) button.setAttribute('aria-pressed', 'true');

        if (piece) {
          const glyph = document.createElement('span');
          glyph.className = `piece piece-${piece.color}`;
          glyph.textContent = PIECE_SYMBOLS[pieceKey(piece)];
          glyph.setAttribute('aria-hidden', 'true');
          button.append(glyph);

          if (legalTargets.includes(square)) {
            const dot = document.createElement('span');
            dot.className = 'capture-ring';
            dot.setAttribute('aria-hidden', 'true');
            button.append(dot);
          }
        } else if (legalTargets.includes(square)) {
          const dot = document.createElement('span');
          dot.className = 'move-dot';
          dot.setAttribute('aria-hidden', 'true');
          button.append(dot);
        }

        // Coordinates are decorative; the square's aria-label carries the identity.
        if (rank === ranks[ranks.length - 1]) {
          const fileLabel = document.createElement('span');
          fileLabel.className = 'coord coord-file';
          fileLabel.setAttribute('aria-hidden', 'true');
          fileLabel.textContent = file;
          button.append(fileLabel);
        }
        if (file === files[0]) {
          const rankLabel = document.createElement('span');
          rankLabel.className = 'coord coord-rank';
          rankLabel.setAttribute('aria-hidden', 'true');
          rankLabel.textContent = rank;
          button.append(rankLabel);
        }

        grid.append(button);
      }
    }

    grid.dataset.turn = activeColor;
  }

  function renderPromotion(): void {
    if (!pendingPromotion || !options.interactive) {
      promotionPanel.hidden = true;
      return;
    }

    const { from, to } = pendingPromotion;
    const color = chess.turn();
    const optionsList = [
      { piece: 'q', label: 'Queen' },
      { piece: 'r', label: 'Rook' },
      { piece: 'b', label: 'Bishop' },
      { piece: 'n', label: 'Knight' },
    ];
    const legalPromotions = new Set<string>(
      legalMovesFrom(from)
        .filter((move) => move.to === to && move.promotion)
        .map((move) => move.promotion as string),
    );

    promotionPanel.innerHTML = '';
    const title = document.createElement('span');
    title.className = 'promotion-title';
    title.textContent = 'Promote to';
    promotionPanel.append(title);

    for (const choice of optionsList) {
      if (!legalPromotions.has(choice.piece)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'promotion-choice';
      button.dataset.promotion = choice.piece;
      const glyph = document.createElement('span');
      glyph.className = `piece piece-${color}`;
      glyph.setAttribute('aria-hidden', 'true');
      glyph.textContent = PIECE_SYMBOLS[`${color}${choice.piece}`];
      const label = document.createElement('span');
      label.textContent = choice.label;
      button.append(glyph, label);
      button.addEventListener('click', () => {
        const pending = pendingPromotion;
        pendingPromotion = null;
        selected = null;
        legalTargets = [];
        promotionPanel.hidden = true;
        if (pending) options.onMove(`${pending.from}${pending.to}${choice.piece}`);
      });
      promotionPanel.append(button);
    }

    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'promotion-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => {
      pendingPromotion = null;
      promotionPanel.hidden = true;
      renderGrid();
    });
    promotionPanel.append(cancel);

    promotionPanel.hidden = false;
  }

  grid.addEventListener('click', (event) => {
    const target = (event.target as HTMLElement).closest<HTMLElement>('[data-square]');
    if (!target) return;
    handleSquareClick(target.dataset.square as Square);
  });

  renderGrid();
}
