import './style.css';
import generatedData from './data/openings.generated.json';
import type {
  Color,
  Line,
  Opening,
  OpeningData,
  ReviewCard,
  Side,
  WrongMove,
} from './data/types';
import { mountBoard } from './components/board';
import { EvalBar } from './components/eval-bar';
import {
  clearProgress,
  emptyProgress,
  loadProgress,
  saveProgress,
  type ProgressState,
} from './lib/progress-store';
import { getDueCards, limitReviewQueue } from './lib/review-queue';
import {
  clearMistakeLog,
  emptyMistakeLog,
  exportMistakes,
  loadMistakeLog,
  mistakeCount,
  recordMistake,
  saveMistakeLog,
  sortedMistakes,
  type MistakeLog,
  type MistakeRecord,
} from './lib/mistake-log';
import { extractSquareRefs, occupantSide, SQUARE_REF_PATTERN } from './lib/comment-refs';
import {
  advanceReview,
  createReviewSession,
  currentReviewCard,
  fenAfterUci,
  revealReview,
  submitReviewAttempt,
  type ReviewSessionState,
} from './lib/review-session';
import { newScheduleCard, reviewSchedule, type Grade } from './lib/scheduler';
import {
  advanceWalkthrough,
  canStepBackWalkthrough,
  createBranchWalk,
  isShowingWrongAttempt,
  createWalkthrough,
  currentWalkthroughMove,
  learnerMoveCounts,
  previousWalkthroughMove,
  retryWalkthrough,
  revealWalkthrough,
  stepBackWalkthrough,
  submitWalkthroughAttempt,
  isFinalLearnerMove,
  walkthroughBoardFen,
  walkthroughExpectedMove,
  type WalkthroughState,
} from './lib/walkthrough-session';

const data = generatedData as unknown as OpeningData;
const app = document.querySelector<HTMLDivElement>('#app');
if (!app) throw new Error('Missing #app mount point.');

const storage = window.localStorage;
const loaded = loadProgress(storage);

let progress: ProgressState = loaded.progress;
let notice: string | null = loaded.warning ?? null;
let grading = false;

/** Mistakes the learner has played, kept separately from progress so a reset
 *  of schedules does not throw away the evidence used to improve the notes. */
const loadedMistakes = loadMistakeLog(storage);
let mistakeLog: MistakeLog = loadedMistakes.log;
if (loadedMistakes.warning) notice = [notice, loadedMistakes.warning].filter(Boolean).join(' ');

/** Upload state for the explicit "Send log" action. */
let sendingMistakes = false;
let sentMistakeCount = 0;

/** Engine evaluation of whatever the board is showing. Always on. */
const evalBar = new EvalBar();

/** FEN currently shown on the board, so the eval bar can follow it. */
function activeBoardFen(): string | null {
  if (view.name === 'review') {
    const card = currentReviewCard(view.session);
    if (!card || view.session.phase === 'complete') return null;
    return view.session.phase === 'feedback' ? card.fenAfter : card.fenBefore;
  }
  if (view.name === 'walkthrough' && view.state.phase !== 'complete') {
    return walkthroughBoardFen(view.state);
  }
  return null;
}

interface WalkthroughResult {
  lineId: string;
  lineName: string;
  mistakes: number;
}

interface LastMoveNote {
  san: string;
  explanation: string;
  yourFen: string;
  replySan: string | null;
  replyExplanation: string | null;
  replyFen: string | null;
}

interface WalkthroughView {
  name: 'walkthrough';
  openingId: string;
  lineIds: string[];
  lineIndex: number;
  learnerColor: Color;
  state: WalkthroughState;
  results: WalkthroughResult[];
  lastMove: LastMoveNote | null;
  lineComplete: boolean;
  /**
   * Which commentary drives the board's square highlights. `null` means
   * nothing is highlighted: highlights are opt-in, chosen by clicking a comment.
   */
  commentFocus: CommentFocus | null;
}

/** `current` is the comment for the move just played (feedback/review). */
type CommentFocus = 'yours' | 'opponent' | 'current';

type View =
  | { name: 'home' }
  | { name: 'opening'; openingId: string }
  | { name: 'review'; openingId: string | null; session: ReviewSessionState; commentFocus: CommentFocus | null }
  | { name: 'mistakes' }
  | WalkthroughView;

let view: View = { name: 'home' };

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

function escapeHtml(value: string | number | null | undefined): string {
  return String(value ?? '').replace(/[&<>"']/g, (character) => HTML_ESCAPES[character] ?? character);
}

/** Render a comment, wrapping square mentions in side-coloured chips. */
function renderCommentText(text: string, fen: string): string {
  const escaped = escapeHtml(text);
  return escaped.replace(SQUARE_REF_PATTERN, (square) => {
    const side = occupantSide(fen, square);
    const kind = side ?? 'empty';
    const title = side
      ? `${square}: square occupied by a ${side} piece`
      : `${square}: square in the position`;
    return `<span class="square-ref square-ref--${kind}" title="${title}">${square}</span>`;
  });
}

function sideName(side: Side): string {
  return side === 'w' ? 'White' : 'Black';
}

function commonWrongMove(
  move: { wrongMoves?: WrongMove[] },
  attemptUci: string | null,
): WrongMove | undefined {
  if (!attemptUci || !move.wrongMoves) return undefined;
  const normalized = attemptUci.toLowerCase();
  return move.wrongMoves.find((wrong) => wrong.uci === normalized);
}

function renderWrongMoveNote(wrong: WrongMove, fenBefore: string): string {
  // The heading follows the note's own verdict. Calling a move that keeps the
  // plan "falls short" would contradict the paragraph underneath it.
  const heading =
    wrong.verdict === 'leaves-line'
      ? `Why ${escapeHtml(wrong.san)} isn't the line`
      : `Why ${escapeHtml(wrong.san)} falls short`;
  return `<div class="wrong-move-note">
    <h3>${heading}</h3>
    <p>${renderCommentText(wrong.explanation, fenBefore)}</p>
  </div>`;
}

function colorName(color: Color): string {
  return color === 'white' ? 'White' : 'Black';
}

/** Vertical evaluation bar shown beside the board. Always on. */
function renderEvalBar(): string {
  return `<div id="eval-bar" class="eval-bar" role="img" aria-label="Engine evaluation">
    <div class="eval-track" data-eval-fill-track>
      <div class="eval-fill" data-eval-fill></div>
    </div>
    <div class="eval-readout">
      <span class="eval-label" data-eval-label hidden>—</span>
      <span class="eval-meta" data-eval-meta></span>
    </div>
  </div>`;
}

function getOpening(openingId: string): Opening | undefined {
  return data.openings.find((opening) => opening.id === openingId);
}

function getLine(lineId: string): Line | undefined {
  for (const opening of data.openings) {
    const line = opening.lines.find((candidate) => candidate.id === lineId);
    if (line) return line;
  }
  return undefined;
}

function persist(): void {
  try {
    saveProgress(progress, storage);
  } catch {
    notice = 'Progress could not be saved in this browser. Storage may be full or disabled.';
  }
}

/**
 * Record a wrong attempt so it can later be turned into a "why this is bad"
 * note. Failures are silent: a full storage backend must not interrupt a drill.
 */
function rememberMistake(input: {
  lineId: string;
  openingId: string;
  lineName: string;
  ply: number;
  fenBefore: string;
  expectedUci: string;
  expectedSan: string;
  attemptUci: string;
  context: 'walkthrough' | 'review';
}): void {
  try {
    const before = mistakeCount(mistakeLog);
    const next = recordMistake(mistakeLog, input);
    if (next === mistakeLog) return;
    mistakeLog = next;
    saveMistakeLog(next, storage);
    // Let a learner notice the log growing without a modal interrupting them.
    if (mistakeCount(next) > before) {
      notice = `Recorded a new mistake for later review — ${mistakeCount(next)} on file.`;
    }
  } catch {
    // Losing one observation is acceptable; breaking the drill is not.
  }
}

function openOpening(openingId: string): void {
  if (!getOpening(openingId)) return;
  view = { name: 'opening', openingId };
  render();
}

function startReview(openingId: string | null): void {
  const dueCards = getDueCards(data.cards, progress.schedules, progress.played, new Date(), openingId);
  view = {
    name: 'review',
    openingId,
    session: createReviewSession(limitReviewQueue(dueCards)),
    commentFocus: null,
  };
  render();
}

function startWalkthrough(openingId: string, lineIds: string[]): void {
  const firstLine = getLine(lineIds[0] ?? '');
  if (!firstLine) return;
  view = {
    name: 'walkthrough',
    openingId,
    lineIds: [...lineIds],
    lineIndex: 0,
    learnerColor: firstLine.learnerColor,
    state: createWalkthrough(firstLine, firstLine.learnerColor),
    results: [],
    lastMove: null,
    lineComplete: false, commentFocus: null,
  };
  render();
}

/**
 * Walk the whole opening as one branching game rather than line by line.
 *
 * Shared opening moves are played once; where the repertoire splits, the
 * learner picks at their own moves and the opponent picks at random, so a
 * single walk can reach any of the lines.
 */
function startBranchWalkthrough(openingId: string): void {
  const opening = getOpening(openingId);
  if (!opening || opening.lines.length === 0) return;
  const colour = opening.lines[0].learnerColor;
  view = {
    name: 'walkthrough',
    openingId,
    lineIds: opening.lines.map((line) => line.id),
    lineIndex: 0,
    learnerColor: colour,
    state: createBranchWalk(opening.lines, colour, Date.now(), opening.name),
    results: [],
    lastMove: null,
    lineComplete: false,
    commentFocus: null,
  };
  render();
}

/**
 * Record that the learner has actually moved in a position. This is what lets
 * its card into spaced review — nothing else does.
 */
function recordPlayed(cardId: string, side: 'w' | 'b'): void {
  const at = new Date().toISOString();
  const existing = progress.played[cardId];
  progress = {
    ...progress,
    played: {
      ...progress.played,
      [cardId]: {
        side,
        firstPlayedAt: existing?.firstPlayedAt ?? at,
        lastPlayedAt: at,
      },
    },
  };
  persist();
}

function handleReviewMove(uci: string): void {
  if (view.name !== 'review' || grading) return;
  const card = currentReviewCard(view.session);
  const nextSession = submitReviewAttempt(view.session, uci);
  view = { ...view, session: nextSession };

  // Playing a card in review also marks the position as played, so a card never
  // silently vanishes if it was queued before this rule existed.
  if (card && nextSession.phase === 'feedback') {
    recordPlayed(card.id, card.side);
  }

  if (card && nextSession.phase === 'feedback' && nextSession.correct === false) {
    rememberMistake({
      lineId: card.lineId,
      openingId: card.openingId,
      lineName: card.lineName,
      ply: card.ply,
      fenBefore: card.fenBefore,
      expectedUci: card.uci,
      expectedSan: card.san,
      attemptUci: uci,
      context: 'review',
    });
  }
  render();
}

function handleRevealReview(): void {
  if (view.name !== 'review') return;
  view = { ...view, session: revealReview(view.session), commentFocus: null };
  render();
}

async function handleGrade(grade: Grade): Promise<void> {
  if (grading || view.name !== 'review') return;
  const reviewView = view;
  const card = currentReviewCard(reviewView.session);
  if (!card || reviewView.session.phase !== 'feedback') return;

  grading = true;
  render();

  try {
    const now = new Date();
    const baseSchedule = progress.schedules[card.id] ?? (await newScheduleCard(card.id, now));
    const updated = await reviewSchedule(baseSchedule, grade, now);
    progress = {
      ...progress,
      schedules: { ...progress.schedules, [card.id]: updated },
    };
    persist();

    if (view === reviewView) {
      view = { ...reviewView, session: advanceReview(reviewView.session), commentFocus: null };
    }
  } catch {
    notice = 'Could not update the review schedule. Please try again.';
  } finally {
    grading = false;
    render();
  }
}

function markLineComplete(current: WalkthroughView): WalkthroughView {
  const line = current.state.line;
  let results = current.results;
  if (!results.some((result) => result.lineId === line.id)) {
    results = [
      ...results,
      { lineId: line.id, lineName: line.name, mistakes: current.state.mistakes },
    ];
    recordWalkthroughCompletion(line.id, current.state.mistakes);
  }
  return { ...current, results, lastMove: null, lineComplete: true };
}

function handleWalkthroughMove(uci: string): void {
  if (view.name !== 'walkthrough') return;
  const attemptedMove = currentWalkthroughMove(view.state);
  const nextState = submitWalkthroughAttempt(view.state, uci);
  view = { ...view, state: nextState, lineComplete: false };

  // This move was actually played, so its card is now learnable. Attempts
  // count whether or not they were right; a reveal never reaches here.
  if (nextState.phase === 'feedback' && attemptedMove) {
    recordPlayed(`${nextState.line.id}#${attemptedMove.ply}`, attemptedMove.side);
  }

  if (nextState.phase === 'feedback' && nextState.correct === false && attemptedMove) {
    rememberMistake({
      lineId: nextState.line.id,
      openingId: view.openingId,
      lineName: nextState.line.name,
      ply: attemptedMove.ply,
      fenBefore: attemptedMove.fenBefore,
      expectedUci: attemptedMove.uci,
      expectedSan: attemptedMove.san,
      attemptUci: uci,
      context: 'walkthrough',
    });
  }

  if (nextState.phase === 'feedback' && nextState.correct === true) {
    if (isFinalLearnerMove(nextState)) {
      view = markLineComplete(view);
      render();
    } else {
      advanceWalkthroughFromFeedback();
    }
    return;
  }
  render();
}

function handleRevealWalkthrough(): void {
  if (view.name !== 'walkthrough') return;
  view = { ...view, state: revealWalkthrough(view.state), lineComplete: false };
  if (view.state.phase === 'feedback' && isFinalLearnerMove(view.state)) {
    view = markLineComplete(view);
  }
  render();
}

function handleRetryWalkthrough(): void {
  if (view.name !== 'walkthrough') return;
  view = { ...view, state: retryWalkthrough(view.state) };
  render();
}

function handleBackWalkthrough(): void {
  if (view.name !== 'walkthrough') return;
  const previous = stepBackWalkthrough(view.state);
  if (previous === view.state) return;
  const wasComplete = view.lineComplete || view.state.phase === 'complete';
  view = {
    ...view,
    state: previous,
    lastMove: null,
    lineComplete: false, commentFocus: null,
    results: wasComplete
      ? view.results.filter((result) => result.lineId !== previous.line.id)
      : view.results,
  };
  render();
}

function handleRestartWalkthrough(): void {
  if (view.name !== 'walkthrough') return;
  const line = view.state.line;
  if (view.state.branch) {
    const opening = getOpening(view.openingId);
    if (opening) {
      view = {
        ...view,
        state: createBranchWalk(opening.lines, view.learnerColor, Date.now(), opening.name),
        lastMove: null,
        lineComplete: false,
        commentFocus: null,
      };
      render();
      return;
    }
  }
  view = {
    ...view,
    state: createWalkthrough(line, view.learnerColor),
    lastMove: null,
    lineComplete: false,
    results: view.results.filter((result) => result.lineId !== line.id),
  };
  render();
}

function recordWalkthroughCompletion(lineId: string, mistakes: number): void {
  const previous = progress.walkthroughs[lineId];
  const bestMistakes =
    previous?.bestMistakes == null ? mistakes : Math.min(previous.bestMistakes, mistakes);
  progress = {
    ...progress,
    walkthroughs: {
      ...progress.walkthroughs,
      [lineId]: {
        completed: true,
        bestMistakes,
        lastCompletedAt: new Date().toISOString(),
      },
    },
  };
  persist();
}

function handleContinueWalkthrough(): void {
  advanceWalkthroughFromFeedback();
}

function advanceWalkthroughFromFeedback(): void {
  if (view.name !== 'walkthrough') return;
  if (view.state.phase !== 'feedback') return;

  const feedbackState = view.state;
  const playedMove = currentWalkthroughMove(feedbackState);
  const replyCandidate = feedbackState.line.moves[feedbackState.index + 1];
  let replySan: string | null = null;
  let replyExplanation: string | null = null;
  let replyFen: string | null = null;
  if (replyCandidate && playedMove && replyCandidate.side !== playedMove.side) {
    replySan = replyCandidate.san;
    replyExplanation = replyCandidate.explanation;
    replyFen = replyCandidate.fenAfter;
  }
  const advanced = advanceWalkthrough(feedbackState);
  if (advanced.phase === 'complete') {
    view = markLineComplete({ ...view, state: feedbackState, lastMove: null });
    render();
    return;
  }
  const lastMove = !playedMove
    ? null
    : {
        san: playedMove.san,
        explanation: playedMove.explanation,
        yourFen: playedMove.fenAfter,
        replySan,
        replyExplanation,
        replyFen,
      };
  // A new position means no comment is selected: highlights stay off until the
  // learner clicks the comment they want mapped onto the board.
  view = { ...view, state: advanced, lastMove, lineComplete: false, commentFocus: null };
  render();
}

function handleNextLine(): void {
  if (view.name !== 'walkthrough') return;
  const nextIndex = view.lineIndex + 1;
  if (nextIndex >= view.lineIds.length) return;
  const nextLine = getLine(view.lineIds[nextIndex]);
  if (!nextLine) return;
  view = {
    ...view,
    lineIndex: nextIndex,
    state: createWalkthrough(nextLine, view.learnerColor),
    lastMove: null,
    lineComplete: false, commentFocus: null,
  };
  render();
}

function handleSide(side: Color): void {
  if (view.name !== 'walkthrough') return;
  const line = view.state.line;
  if (view.state.branch) {
    const opening = getOpening(view.openingId);
    if (opening) {
      view = {
        ...view,
        learnerColor: side,
        state: createBranchWalk(opening.lines, side, Date.now(), opening.name),
        lastMove: null,
        lineComplete: false,
        commentFocus: null,
      };
      render();
      return;
    }
  }
  view = {
    ...view,
    learnerColor: side,
    state: createWalkthrough(line, side),
    lastMove: null,
    lineComplete: false, commentFocus: null,
  };
  render();
}

function handleResetProgress(): void {
  const confirmed = window.confirm(
    'Reset all spaced-repetition schedules and walkthrough completion data in this browser? This cannot be undone.',
  );
  if (!confirmed) return;

  try {
    clearProgress(storage);
    progress = emptyProgress();
    view = { name: 'home' };
    notice = 'All local progress has been reset.';
  } catch {
    notice = 'Progress could not be reset because browser storage is unavailable.';
  }
  render();
}

function renderNotice(): string {
  if (!notice) return '';
  return `<div class="notice" role="status">
    <span>${escapeHtml(notice)}</span>
    <button type="button" class="notice-dismiss" data-action="dismiss-notice" aria-label="Dismiss message">×</button>
  </div>`;
}

function renderLineItem(opening: Opening, line: Line): string {
  const walkthrough = progress.walkthroughs[line.id];
  const completed = walkthrough?.completed === true;
  const fullMoves = Math.ceil(line.moves.length / 2);
  const sideChip = `Learn as ${colorName(line.learnerColor)}`;
  const searchText = [line.name, line.description, line.learnerColor, line.source ?? '']
    .join(' ')
    .toLowerCase();

  let walkedChip = '';
  if (completed) {
    const best = walkthrough.bestMistakes;
    const detail =
      best === 0 ? ' · flawless' : best != null ? ` · best: ${best} mistake${best === 1 ? '' : 's'}` : '';
    walkedChip = `<span class="chip chip-done">Walked${detail}</span>`;
  }

  return `<li class="line-item" data-line-row data-walked="${completed ? 'true' : 'false'}" data-search="${escapeHtml(searchText)}">
    <div class="line-info">
      <div class="line-title-row">
        <h4>${escapeHtml(line.name)}</h4>
        <span class="chip chip-side">${sideChip}</span>
        ${walkedChip}
      </div>
      <p class="line-description">${escapeHtml(line.description)}</p>
      <p class="line-meta">${line.moves.length} plies · ${fullMoves} full move${fullMoves === 1 ? '' : 's'}${line.source ? ` · ${escapeHtml(line.source)}` : ''}</p>
    </div>
    <button type="button" class="btn btn-secondary line-start" data-action="walk-line" data-opening="${escapeHtml(opening.id)}" data-line="${escapeHtml(line.id)}">Walk this line</button>
  </li>`;
}

function renderOpeningSummaryCard(opening: Opening, now: Date): string {
  const openingDue = getDueCards(data.cards, progress.schedules, progress.played, now, opening.id);
  const lineCount = opening.lines.length;
  const walked = opening.lines.filter((line) => progress.walkthroughs[line.id]?.completed).length;
  const percent = lineCount === 0 ? 0 : Math.round((walked / lineCount) * 100);
  const dueLabel = openingDue.length === 0 ? 'No reviews due' : `Review due (${openingDue.length})`;
  return `<article class="opening-card opening-summary-card">
    <div class="opening-head">
      <div class="opening-title">
        <p class="eyebrow">Opening</p>
        <h3>${escapeHtml(opening.name)}<span class="line-count">${lineCount} line${lineCount === 1 ? '' : 's'}</span></h3>
        <p class="opening-description">${escapeHtml(opening.description)}</p>
      </div>
    </div>
    <div class="opening-progress-block">
      <div class="opening-progress-label">
        <span>${walked} of ${lineCount} line${lineCount === 1 ? '' : 's'} walked</span>
        <span>${percent}%</span>
      </div>
      <div class="progress-track" role="progressbar" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${percent}" aria-label="${escapeHtml(opening.name)} walkthrough progress">
        <span style="width:${percent}%"></span>
      </div>
    </div>
    <div class="opening-actions opening-actions-home">
      <button type="button" class="btn btn-primary" data-action="open-opening" data-opening="${escapeHtml(opening.id)}">View lines</button>
      <button type="button" class="btn btn-ghost" data-action="review-opening" data-opening="${escapeHtml(opening.id)}" ${openingDue.length === 0 ? 'disabled' : ''}>${dueLabel}</button>
    </div>
  </article>`;
}

function renderOpeningView(view: Extract<View, { name: 'opening' }>): string {
  const opening = getOpening(view.openingId);
  if (!opening) {
    return `<section class="complete-wrap"><div class="complete-card"><h1>Opening not found</h1><button type="button" class="btn btn-primary" data-action="home">Back to all openings</button></div></section>`;
  }

  const now = new Date();
  const openingDue = getDueCards(data.cards, progress.schedules, progress.played, now, opening.id);
  const lineCount = opening.lines.length;
  const walked = opening.lines.filter((line) => progress.walkthroughs[line.id]?.completed).length;
  const unwalked = lineCount - walked;
  const dueLabel = openingDue.length === 0 ? 'No reviews due' : `Review due (${openingDue.length})`;

  return `<header class="opening-detail-head">
    <button type="button" class="back-link" data-action="home">← All openings</button>
    <div class="opening-detail-title-row">
      <div>
        <p class="eyebrow">Opening repertoire</p>
        <h1>${escapeHtml(opening.name)}</h1>
        <p class="opening-detail-description">${escapeHtml(opening.description)}</p>
      </div>
      <div class="opening-detail-actions">
        <button type="button" class="btn btn-primary" data-action="walk-opening" data-opening="${escapeHtml(opening.id)}">Walk the branches</button>
        <button type="button" class="btn btn-secondary" data-action="review-opening" data-opening="${escapeHtml(opening.id)}" ${openingDue.length === 0 ? 'disabled' : ''}>${dueLabel}</button>
      </div>
    </div>
    <div class="opening-meta-row">
      <span class="meta-pill">${lineCount} line${lineCount === 1 ? '' : 's'}</span>
      <span class="meta-pill">${walked} / ${lineCount} walked</span>
      <span class="meta-pill">${openingDue.length} card${openingDue.length === 1 ? '' : 's'} due</span>
    </div>
    ${openingDue.length === 0 ? '<p class="unlock-note">Play a move in a walkthrough to unlock that position in spaced review.</p>' : ''}
  </header>
  <section class="opening-lines-section">
    <div class="line-toolbar">
      <label class="search-box">
        <span class="sr-only">Search lines</span>
        <input id="line-search" type="search" placeholder="Search lines by name or description" autocomplete="off" />
      </label>
      <div class="line-filters" role="group" aria-label="Filter lines">
        <button type="button" class="filter-chip is-active" data-action="line-filter" data-filter="all" aria-pressed="true">All <span>${lineCount}</span></button>
        <button type="button" class="filter-chip" data-action="line-filter" data-filter="unwalked" aria-pressed="false">Not walked <span>${unwalked}</span></button>
        <button type="button" class="filter-chip" data-action="line-filter" data-filter="walked" aria-pressed="false">Walked <span>${walked}</span></button>
      </div>
    </div>
    <p id="line-visibility" class="muted line-visibility" aria-live="polite">Showing ${lineCount} of ${lineCount} line${lineCount === 1 ? '' : 's'}</p>
    <ul class="line-list line-list-detail">
      ${opening.lines.map((line) => renderLineItem(opening, line)).join('')}
    </ul>
    <p id="line-empty" class="empty-filter" hidden>No lines match this search and filter.</p>
  </section>`;
}

function applyLineFilters(): void {
  const input = app!.querySelector<HTMLInputElement>('#line-search');
  const activeFilter = app!.querySelector<HTMLElement>('.filter-chip.is-active');
  const query = (input?.value ?? '').trim().toLowerCase();
  const filter = activeFilter?.dataset.filter ?? 'all';
  let shown = 0;
  let total = 0;

  app!.querySelectorAll<HTMLElement>('[data-line-row]').forEach((row) => {
    total += 1;
    const matchesQuery = query.length === 0 || (row.dataset.search ?? '').includes(query);
    const matchesFilter =
      filter === 'all' ||
      (filter === 'walked' ? row.dataset.walked === 'true' : row.dataset.walked !== 'true');
    const visible = matchesQuery && matchesFilter;
    row.hidden = !visible;
    if (visible) shown += 1;
  });

  const visibility = app!.querySelector<HTMLElement>('#line-visibility');
  if (visibility) visibility.textContent = `Showing ${shown} of ${total} line${total === 1 ? '' : 's'}`;
  const empty = app!.querySelector<HTMLElement>('#line-empty');
  if (empty) empty.hidden = shown !== 0;
}

function renderHome(): string {
  const now = new Date();
  const dueAll = getDueCards(data.cards, progress.schedules, progress.played, now);
  const lines = data.openings.flatMap((opening) => opening.lines);
  const completedLines = lines.filter((line) => progress.walkthroughs[line.id]?.completed).length;

  return `<header class="hero">
    <div class="hero-copy">
      <p class="eyebrow">Chess opening trainer</p>
      <h1>Learn the lines.<br><span>Make the moves stick.</span></h1>
      <p class="lede">Walk through an opening move by move, then let spaced repetition bring the right moves back at the right time.</p>
      <div class="hero-actions">
        <button type="button" class="btn btn-primary btn-large" data-action="review-all" ${dueAll.length === 0 ? 'disabled' : ''}>${dueAll.length === 0 ? 'Nothing due yet' : 'Review due cards'}${dueAll.length > 0 ? `<span class="btn-count">${dueAll.length}</span>` : ''}</button>
        <a class="btn btn-secondary btn-large" href="#openings">Browse openings</a>
      </div>
      ${dueAll.length === 0 ? '<p class="hero-note">Play a move in a walkthrough to unlock that card for spaced review.</p>' : ''}
    </div>
    <div class="hero-stats" aria-label="Progress summary">
      <div class="stat"><span class="stat-number">${dueAll.length}</span><span class="stat-label">cards due now</span></div>
      <div class="stat"><span class="stat-number">${completedLines}<span class="stat-slash">/</span>${lines.length}</span><span class="stat-label">lines walked</span></div>
      <div class="stat"><span class="stat-number">${data.openings.length}</span><span class="stat-label">openings</span></div>
      <div class="stat"><span class="stat-number">${data.cards.length}</span><span class="stat-label">cards in deck</span></div>
    </div>
  </header>
  <section class="openings-section" id="openings">
    <div class="section-heading">
      <div>
        <p class="eyebrow">Repertoire</p>
        <h2>Choose an opening</h2>
      </div>
      <p>Openings hold their own named lines and progress. Each position you actually play is unlocked for spaced review — playing a line as White does not queue Black's moves — then comes back when it is due.</p>
    </div>
    <div class="opening-grid">
      ${data.openings.map((opening) => renderOpeningSummaryCard(opening, now)).join('')}
    </div>
  </section>
  <footer class="footer-card">
    <div>
      <strong>Saved in this browser</strong>
      <p>Spaced-repetition schedules and walkthrough completions stay on this device. No account or network connection is needed.</p>
    </div>
    <div class="footer-actions">
      <button type="button" class="btn btn-secondary btn-small" data-action="mistakes">
        Mistake log${mistakeCount(mistakeLog) > 0 ? ` <span class="btn-count">${mistakeCount(mistakeLog)}</span>` : ''}
      </button>
      <button type="button" class="btn btn-danger btn-small" data-action="reset-progress">Reset progress</button>
    </div>
  </footer>`;
}

/** The "Why this move?" callout. Clicking it toggles the board's square highlights. */
function renderExplanation(
  text: string,
  fen: string,
  focus: CommentFocus | null,
  title = 'Why this move?',
): string {
  const active = focus === 'current';
  return `<div class="explanation is-focusable${active ? ' is-active' : ''}" data-action="focus-comment" data-focus="current" role="button" tabindex="0" aria-pressed="${active}">
      <h3>${escapeHtml(title)}<span class="focus-hint">${active ? 'Highlighting' : 'Show on board'}</span></h3>
      <p>${renderCommentText(text, fen)}</p>
    </div>`;
}

/** True when the shipped data already explains this exact wrong move. */
function mistakeHasNote(record: MistakeRecord): boolean {
  for (const opening of data.openings) {
    for (const line of opening.lines) {
      if (line.id !== record.lineId) continue;
      const move = line.moves.find((candidate) => candidate.ply === record.ply);
      if (!move) return false;
      return (move.wrongMoves ?? []).some((wrong) => wrong.uci === record.attemptUci);
    }
  }
  return false;
}

/** Injected by vite.config.ts from VITE_UPLOAD_TOKEN at build time. */
declare const __UPLOAD_TOKEN__: string;

/**
 * The shared upload token, or '' when this build was made without one. With no
 * token the Send button is disabled rather than failing at the server.
 */
const UPLOAD_TOKEN = typeof __UPLOAD_TOKEN__ === 'string' ? __UPLOAD_TOKEN__ : '';

/** Send the log to the server. Only ever called from the learner's own tap. */
async function sendMistakes(): Promise<void> {
  if (!UPLOAD_TOKEN) {
    notice = 'This build has no upload token, so sending is disabled. Use Download instead.';
    render();
    return;
  }
  const payload = exportMistakes(mistakeLog);
  if (payload.mistakes.length === 0) {
    notice = 'There are no recorded mistakes to send yet.';
    render();
    return;
  }
  if (!window.confirm(`Send ${payload.mistakes.length} recorded mistake(s) to the trainer's server so their explanations can be improved?`)) {
    return;
  }

  sendingMistakes = true;
  render();
  try {
    const response = await fetch('api/mistakes', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        // The token proves this came from the trainer's own build.
        'X-Upload-Token': UPLOAD_TOKEN,
      },
      body: JSON.stringify(payload),
    });
    if (response.status === 401) {
      throw new Error('the server rejected the upload token');
    }
    if (!response.ok) {
      throw new Error(`Server replied ${response.status}`);
    }
    await response.json(); // { ok, saved, count, analysis }
    sentMistakeCount = payload.mistakes.length;
    notice = `Sent ${payload.mistakes.length} mistake(s). The engine is writing explanations…`;
    sendingMistakes = false;
    render();
    // The notes are compiled into the bundle, so wait for the rebuild before
    // telling the learner their comments have changed.
    await watchAnalysis();
  } catch (error) {
    sendingMistakes = false;
    notice = `Could not send the log: ${error instanceof Error ? error.message : 'network error'}. You can still export it to a file.`;
    render();
  }
}

/** Poll the server until the analysis finishes, then report what changed. */
async function watchAnalysis(): Promise<void> {
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 2500));
    let status: { state?: string; added?: number; error?: string | null } = {};
    try {
      const response = await fetch('api/mistakes/status', { cache: 'no-store' });
      status = (await response.json()) as typeof status;
    } catch {
      continue; // transient: the rebuild briefly restarts nothing, but be tolerant
    }
    if (status.state === 'running') {
      notice = 'The engine is still working through your mistakes…';
      render();
      continue;
    }
    if (status.state === 'failed') {
      notice = `Sent, but writing the notes failed (${status.error ?? 'unknown error'}). The mistakes were stored, so they can be processed later.`;
      render();
      return;
    }
    if (status.state === 'done') {
      const added = status.added ?? 0;
      notice =
        added > 0
          ? `Sent ${sentMistakeCount} mistake(s). ${added} new explanation${added === 1 ? '' : 's'} added — reload to see them.`
          : `Sent ${sentMistakeCount} mistake(s). Nothing new to explain: these positions already have notes.`;
      render();
      return;
    }
  }
  notice = `Sent ${sentMistakeCount} mistake(s). The analysis is taking longer than expected — reload in a minute to see any new notes.`;
  render();
}

function downloadMistakes(): void {
  const payload = exportMistakes(mistakeLog);
  if (payload.mistakes.length === 0) {
    notice = 'There are no recorded mistakes to export yet.';
    render();
    return;
  }
  const stamp = payload.exportedAt.slice(0, 10);
  const blob = new Blob([`${JSON.stringify(payload, null, 2)}\n`], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = `chess-mistakes-${stamp}.json`;
  document.body.append(link);
  link.click();
  link.remove();
  // Revoke on the next tick so the click has definitely been handled.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  notice = `Exported ${payload.mistakes.length} mistakes to chess-mistakes-${stamp}.json.`;
  render();
}

/**
 * The mistakes the trainer has seen, in the form the note-writing step needs.
 * This is the "go back later and explain it" surface.
 */
function renderMistakes(): string {
  const records = sortedMistakes(mistakeLog);
  const withNotes = records.filter(mistakeHasNote).length;
  const pending = records.length - withNotes;

  const header = `<header class="view-top">
    <button type="button" class="back-link" data-action="home">← Back to all openings</button>
    <div class="view-title-row">
      <div>
        <p class="eyebrow">Mistake log</p>
        <h1>Moves worth explaining</h1>
      </div>
      <span class="counter">${records.length}<span class="counter-sep">/</span>${data.cards.length} positions</span>
    </div>
  </header>`;

  if (records.length === 0) {
    return `${header}
    <section class="complete-wrap">
      <div class="complete-card">
        <p class="eyebrow">Nothing recorded</p>
        <h1>No mistakes yet</h1>
        <p class="complete-lede">When a move you play does not match the line, it is noted here. Those notes are the raw material for better explanations of why a move is wrong.</p>
        <div class="button-row">
          <button type="button" class="btn btn-primary" data-action="home">Back to home</button>
        </div>
      </div>
    </section>`;
  }

  const rows = records
    .map((record) => {
      const explained = mistakeHasNote(record);
      return `<li class="mistake-row">
        <div class="mistake-main">
          <p class="mistake-line">${escapeHtml(record.lineName)} · move ${Math.ceil(record.ply / 2)}</p>
          <p class="mistake-moves">
            <span class="mistake-played">${escapeHtml(record.attemptSan || record.attemptUci)}</span>
            <span class="mistake-arrow">instead of</span>
            <span class="mistake-expected">${escapeHtml(record.expectedSan || record.expectedUci)}</span>
          </p>
          <p class="mistake-meta">
            seen ${record.count}×${record.context === 'review' ? ' · in review' : ''} · last ${escapeHtml(record.lastSeenAt.slice(0, 10))}
          </p>
        </div>
        <span class="mistake-badge ${explained ? 'is-explained' : 'needs-note'}">${explained ? 'Explained' : 'Needs note'}</span>
      </li>`;
    })
    .join('');

  return `${header}
  <div class="study-layout">
    <div class="study-stage">
      <section class="panel mistake-panel">
        <div class="mistake-summary">
          <div class="summary-stats">
            <div><strong>${records.length}</strong><span>distinct</span></div>
            <div><strong>${withNotes}</strong><span>explained</span></div>
            <div><strong>${pending}</strong><span>need notes</span></div>
          </div>
          <p class="complete-note">
            Saved in this browser only. Export the log to have explanations written into the
            app's notes for these exact positions — the next time you play one, you will see why it falls short.
          </p>
          <div class="button-row">
            <button type="button" class="btn btn-primary" data-action="send-mistakes" ${sendingMistakes || !UPLOAD_TOKEN ? 'disabled' : ''}>
              ${sendingMistakes ? 'Sending…' : 'Send log'}
            </button>
            <button type="button" class="btn btn-secondary" data-action="export-mistakes">Download instead</button>
            <button type="button" class="btn btn-danger btn-small" data-action="clear-mistakes">Clear log</button>
          </div>
          <p class="send-note">
            Nothing is sent on its own. <strong>Send log</strong> asks for confirmation, then posts this
            device's mistakes to the trainer's own server so explanations can be written for them —
            nothing else is included (no times of day, no other browsing data).
            ${sentMistakeCount > 0 ? `<br><span class="send-done">Last send: ${sentMistakeCount} mistake(s).</span>` : ''}
          </p>
        </div>
        <ul class="mistake-list">${rows}</ul>
      </section>
    </div>
    <aside class="panel study-panel">
      <div class="context-block">
        <p class="eyebrow">How this improves the app</p>
        <p class="line-summary">
          Each entry is a real position you got wrong. Explanations for exactly these moves can be
          added to <code>data/mistake-explanations.json</code> and rebuilt into the app, so the
          "why this falls short" note appears the moment you play it again.
        </p>
      </div>
      <p class="move-progress">Nothing here changes how the drills behave.</p>
      <div class="panel-foot">
        <button type="button" class="link-btn" data-action="home">Back to home</button>
        <span>Device-local, like your progress.</span>
      </div>
    </aside>
  </div>`;
}


function renderReviewFeedback(card: ReviewCard, session: ReviewSessionState, focus: CommentFocus | null): string {
  const tone = session.revealed ? 'revealed' : session.correct ? 'correct' : 'wrong';
  const title = session.revealed ? 'Answer revealed' : session.correct ? 'Correct' : 'Not quite';
  const mark = session.revealed ? '?' : session.correct ? '✓' : '×';
  const wrongMove =
    !session.correct && !session.revealed ? commonWrongMove(card, session.attemptUci) : undefined;
  const gradeOptions: Array<[Grade, string, string]> = [
    ['again', 'Again', 'Forgot'],
    ['hard', 'Hard', 'Difficult'],
    ['good', 'Good', 'Recalled'],
    ['easy', 'Easy', 'Easy'],
  ];

  return `<div class="feedback feedback-${tone}">
    <div class="feedback-head">
      <span class="feedback-mark" aria-hidden="true">${mark}</span>
      <div>
        <p class="eyebrow">${title}</p>
        <p class="expected-move">${escapeHtml(card.san)}<span class="uci">${escapeHtml(card.uci)}</span></p>
      </div>
    </div>
    ${wrongMove ? renderWrongMoveNote(wrongMove, card.fenBefore) : ''}
    ${renderExplanation(
      card.explanation,
      card.fenAfter,
      focus,
      session.correct === false && !session.revealed && session.attemptUci
        ? `Why the line plays ${card.san}`
        : 'Why this move?',
    )}
    <div class="grade-block">
      <p class="grade-prompt">${grading ? 'Saving your review…' : 'How well did you recall it?'}</p>
      <div class="grade-buttons">
        ${gradeOptions
          .map(
            ([grade, label, hint]) => `<button type="button" class="grade-btn grade-${grade}" data-action="grade" data-grade="${grade}" ${grading ? 'disabled' : ''}>
              <span class="grade-label">${label}</span>
              <span class="grade-hint">${hint}</span>
            </button>`,
          )
          .join('')}
      </div>
    </div>
  </div>`;
}

function renderReviewEmpty(opening: Opening | undefined): string {
  return `<section class="complete-wrap">
    <div class="complete-card">
      <p class="eyebrow">Spaced review</p>
      <h1>Nothing due right now</h1>
      <p class="complete-lede">${opening ? `${escapeHtml(opening.name)} has no cards due.` : 'No cards are due.'} Walk an opening line to study, or come back when reviews are due.</p>
      <div class="button-row">
        <button type="button" class="btn btn-primary" data-action="home">Back to home</button>
      </div>
    </div>
  </section>`;
}

function renderReviewSummary(view: Extract<View, { name: 'review' }>, opening: Opening | undefined): string {
  const session = view.session;
  const reviewed = session.reviewedCount;
  const correct = session.correctFirstCount;
  const missed = reviewed - correct;
  const accuracy = reviewed > 0 ? Math.round((correct / reviewed) * 100) : 0;
  const remaining = getDueCards(data.cards, progress.schedules, progress.played, new Date(), view.openingId).length;
  const reviewAgainAttributes = view.openingId
    ? `data-action="review-opening" data-opening="${escapeHtml(view.openingId)}"`
    : 'data-action="review-all"';
  const nextButton =
    remaining > 0
      ? `<button type="button" class="btn btn-secondary" ${reviewAgainAttributes}>Review remaining (${remaining})</button>`
      : '';
  const note =
    remaining > 0
      ? `${remaining} card${remaining === 1 ? ' is' : 's are'} still due. You can keep going now or come back later — your schedule is saved.`
      : 'You are caught up for now. The next cards will appear when they are due.';
  const lede =
    reviewed > 0
      ? `${accuracy}% first-try accuracy${missed === 0 ? ' — every move came back cleanly.' : ` · ${missed} move${missed === 1 ? '' : 's'} to keep sharp.`}`
      : 'Choose a deck below when reviews are due.';

  return `<section class="complete-wrap">
    <div class="complete-card">
      <p class="eyebrow">Session complete${opening ? ` · ${escapeHtml(opening.name)}` : ''}</p>
      <h1>${reviewed === 0 ? 'No cards reviewed' : `${reviewed} card${reviewed === 1 ? '' : 's'} reviewed`}</h1>
      <p class="complete-lede">${escapeHtml(lede)}</p>
      <div class="summary-stats">
        <div><strong>${reviewed}</strong><span>reviewed</span></div>
        <div><strong>${correct}</strong><span>first-try correct</span></div>
        <div><strong>${remaining}</strong><span>still due</span></div>
      </div>
      <p class="complete-note">${escapeHtml(note)}</p>
      <div class="button-row">
        <button type="button" class="btn btn-primary" data-action="home">Back to home</button>
        ${nextButton}
      </div>
    </div>
  </section>`;
}

function renderReview(view: Extract<View, { name: 'review' }>): string {
  const opening = view.openingId ? getOpening(view.openingId) : undefined;
  const cards = view.session.cards;

  if (cards.length === 0) return renderReviewEmpty(opening);
  if (view.session.phase === 'complete') return renderReviewSummary(view, opening);

  const card = currentReviewCard(view.session);
  if (!card) return '';
  const inFeedback = view.session.phase === 'feedback';
  const currentSide = sideName(card.side);
  const openingLabel = opening ? ` · ${escapeHtml(opening.name)}` : '';
  const promptBlock = inFeedback
    ? renderReviewFeedback(card, view.session, view.commentFocus)
    : `<div class="prompt-block">
        <h2>Find the next move</h2>
        <p>This position comes from <strong>${escapeHtml(card.lineName)}</strong>. Make the move you have learned for <strong>${currentSide.toLowerCase()}</strong>.</p>
        <button type="button" class="btn btn-ghost" data-action="reveal-review">Reveal answer</button>
      </div>`;

  return `<header class="view-top">
    <button type="button" class="back-link" data-action="home">← Back to all openings</button>
    <div class="view-title-row">
      <div>
        <p class="eyebrow">Spaced review${openingLabel}</p>
        <h1>${opening ? escapeHtml(opening.name) : 'All openings'}</h1>
      </div>
      <span class="counter">Card ${view.session.index + 1}<span class="counter-sep">/</span>${cards.length}</span>
    </div>
  </header>
  <div class="study-layout">
    <div class="study-stage">
      <div class="board-column">
        <div class="board-frame">
          <div id="board-host" class="board-host"></div>
          ${renderEvalBar()}
        </div>
        <p class="board-hint">${inFeedback ? (view.session.correct === false && !view.session.revealed ? 'Your move is on the board — highlighted in red. The note below explains why it falls short.' : 'The expected move is highlighted on the board.') : 'Select a piece, then its destination square.'}</p>
      </div>
      ${inFeedback ? `<div class="board-comment">${promptBlock}</div>` : ''}
    </div>
    <aside class="panel study-panel">
      <div class="study-meta">
        <div class="context-block">
          <p class="eyebrow">Review card</p>
          <h2 class="line-heading">${escapeHtml(card.lineName)}</h2>
          <p class="muted">Move ${Math.ceil(card.ply / 2)} · ${currentSide} to move</p>
          <button type="button" class="explore-line-link" data-action="walk-line" data-opening="${escapeHtml(card.openingId)}" data-line="${escapeHtml(card.lineId)}">Explore this line →</button>
        </div>
      </div>
      ${inFeedback ? '' : promptBlock}
      <div class="panel-foot">
        <button type="button" class="link-btn" data-action="home">End session</button>
        <span>Progress saves after each grade.</span>
      </div>
    </aside>
  </div>`;
}

function renderWalkthroughFeedback(view: WalkthroughView, move: NonNullable<ReturnType<typeof currentWalkthroughMove>>): string {
  const state = view.state;
  const lineComplete = view.lineComplete;
  const tone = state.revealed ? 'revealed' : state.correct ? 'correct' : 'wrong';
  const title = state.revealed ? 'Move revealed' : state.correct ? 'Correct' : 'Not quite';
  const mark = state.revealed ? '?' : state.correct ? '✓' : '×';
  const wrongMove =
    !state.correct && !state.revealed ? commonWrongMove(move, state.attemptUci) : undefined;
  const retryButton =
    !state.correct && !state.revealed
      ? '<button type="button" class="btn btn-secondary" data-action="retry-walkthrough">Try again</button>'
      : '';
  const nextLine = view.lineIds[view.lineIndex + 1] ? getLine(view.lineIds[view.lineIndex + 1]) : undefined;
  const openingName = getOpening(view.openingId)?.name ?? view.openingId;
  const mistakes = state.mistakes;
  const completionBanner = lineComplete
    ? `<div class="line-complete-banner" role="status">
        <span class="feedback-mark" aria-hidden="true">✓</span>
        <div>
          <p class="eyebrow">${!nextLine && view.lineIds.length > 1 ? 'Line complete · all lines walked' : 'Line complete'}</p>
          <p>${mistakes === 0 ? 'Flawless — every move found on the first try.' : `${mistakes} mistake${mistakes === 1 ? '' : 's'} along the way.`}</p>
        </div>
      </div>`
    : '';
  const completionActions = lineComplete
    ? `<div class="button-row completion-actions">
        ${nextLine ? `<button type="button" class="btn btn-primary" data-action="next-line">Next line: ${escapeHtml(nextLine.name)}</button>` : ''}
        <button type="button" class="btn btn-secondary" data-action="open-opening" data-opening="${escapeHtml(view.openingId)}">Back to ${escapeHtml(openingName)}</button>
        <button type="button" class="btn btn-ghost" data-action="home">All openings</button>
      </div>`
    : `<div class="button-row">
        ${retryButton}
        <button type="button" class="btn btn-primary" data-action="continue-walkthrough">Continue</button>
      </div>`;

  return `<div class="feedback feedback-${tone}">
    <div class="feedback-head">
      <span class="feedback-mark" aria-hidden="true">${mark}</span>
      <div>
        <p class="eyebrow">${title}</p>
        <p class="expected-move">${escapeHtml(move.san)}<span class="uci">${escapeHtml(move.uci)}</span></p>
      </div>
    </div>
    ${wrongMove ? renderWrongMoveNote(wrongMove, move.fenBefore) : ''}
    ${renderExplanation(
      move.explanation,
      move.fenAfter,
      view.commentFocus,
      isShowingWrongAttempt(state) ? `Why the line plays ${move.san}` : 'Why this move?',
    )}
    ${completionBanner}
    ${completionActions}
    <p class="source-note">Repertoire guidance from this line's notes.</p>
  </div>`;
}

function renderLastMoveNote(note: LastMoveNote, focus: CommentFocus | null): string {
  const replyCard =
    note.replySan && note.replyExplanation
      ? `<div class="last-move-card last-move-card--opponent${focus === 'opponent' ? ' is-active' : ''}" data-action="focus-comment" data-focus="opponent" role="button" tabindex="0" aria-pressed="${focus === 'opponent'}">
          <p class="last-move-label">Opponent's reply <span class="last-move-san">${escapeHtml(note.replySan)}</span><span class="focus-hint">${focus === 'opponent' ? 'Highlighting' : 'Show on board'}</span></p>
          <p class="last-move-text">${renderCommentText(note.replyExplanation, note.replyFen ?? note.yourFen)}</p>
        </div>`
      : '';
  return `<div class="last-move-note">
    <div class="last-move-card last-move-card--yours${focus === 'yours' ? ' is-active' : ''}" data-action="focus-comment" data-focus="yours" role="button" tabindex="0" aria-pressed="${focus === 'yours'}">
      <p class="last-move-label">Your move <span class="last-move-san">${escapeHtml(note.san)}</span><span class="focus-hint">${focus === 'yours' ? 'Highlighting' : 'Show on board'}</span></p>
      <p class="last-move-text">${renderCommentText(note.explanation, note.yourFen)}</p>
    </div>
    ${replyCard}
  </div>`;
}

function renderMoveHistory(state: WalkthroughState): string {
  const shownCount = state.phase === 'feedback' ? state.index + 1 : state.index;
  const moves = state.line.moves.slice(0, shownCount);
  if (moves.length === 0) {
    return `<div class="move-history"><h3>Line so far</h3><p class="muted">The line starts with your move.</p></div>`;
  }

  const rows: string[] = [];
  for (let index = 0; index < moves.length; index += 2) {
    const whiteMove = moves[index];
    const blackMove = moves[index + 1];
    rows.push(`<div class="move-row">
      <span class="move-number">${Math.ceil(whiteMove.ply / 2)}.</span>
      <span class="move-san">${escapeHtml(whiteMove.san)}</span>
      <span class="move-san">${blackMove ? escapeHtml(blackMove.san) : ''}</span>
    </div>`);
  }

  return `<div class="move-history"><h3>Line so far</h3><div class="move-list">${rows.join('')}</div></div>`;
}

function renderWalkthrough(view: WalkthroughView): string {
  const opening = getOpening(view.openingId);
  const line = view.state.line;
  const openingName = opening?.name ?? view.openingId;
  const header = `<header class="view-top">
    <button type="button" class="back-link" data-action="open-opening" data-opening="${escapeHtml(view.openingId)}">← Back to ${escapeHtml(openingName)}</button>
    <div class="view-title-row">
      <div>
        <p class="eyebrow">${escapeHtml(openingName)} · Guided walkthrough</p>
        <h1>${escapeHtml(line.name)}</h1>
      </div>
      <span class="counter">${
        view.state.branch
          ? 'All lines'
          : `Line ${view.lineIndex + 1}<span class="counter-sep">/</span>${view.lineIds.length}`
      }</span>
    </div>
  </header>`;

  const move = currentWalkthroughMove(view.state);
  const expected = walkthroughExpectedMove(view.state);
  if (!move || !expected) return header;

  const inFeedback = view.state.phase === 'feedback';
  const counts = learnerMoveCounts(view.state);
  const learnerSide = colorName(view.learnerColor);
  const mistakeNote =
    view.state.mistakes > 0
      ? ` · ${view.state.mistakes} mistake${view.state.mistakes === 1 ? '' : 's'}`
      : '';

  return `${header}
  <div class="study-layout">
    <div class="study-stage">
      <div class="board-column">
        <div class="board-frame">
          <div id="board-host" class="board-host"></div>
          ${renderEvalBar()}
        </div>
        <p class="board-hint">${inFeedback ? (isShowingWrongAttempt(view.state) ? 'Your move is on the board — highlighted in red. The note below explains why it falls short.' : 'The expected move is highlighted on the board.') : 'Select a piece, then its destination square.'}</p>
      </div>
      <div class="board-comment">
        ${inFeedback && move ? renderWalkthroughFeedback(view, move) : ''}
        ${!inFeedback && view.lastMove ? renderLastMoveNote(view.lastMove, view.commentFocus) : ''}
      </div>
    </div>
    <aside class="panel study-panel">
      <div class="study-meta">
        <div class="context-block">
          <p class="eyebrow">${escapeHtml(openingName)}</p>
          <p class="line-summary">${escapeHtml(line.description)}</p>
          <div class="side-toggle">
            <span class="side-toggle-label">Practice as</span>
            <div class="segmented" role="group" aria-label="Practice side">
              <button type="button" class="segment ${view.learnerColor === 'white' ? 'is-active' : ''}" data-action="side" data-side="white" aria-pressed="${view.learnerColor === 'white'}">White</button>
              <button type="button" class="segment ${view.learnerColor === 'black' ? 'is-active' : ''}" data-action="side" data-side="black" aria-pressed="${view.learnerColor === 'black'}">Black</button>
            </div>
          </div>
          <p class="move-progress">Your moves: ${counts.found}${view.state.branch ? '' : ` / ${counts.total}`}${mistakeNote}</p>
          ${view.state.branch?.note ? `<p class="branch-note">${escapeHtml(view.state.branch.note)}</p>` : ''}
          <div class="walkthrough-controls">
            <button type="button" class="btn btn-ghost btn-small" data-action="back-walkthrough" ${canStepBackWalkthrough(view.state) ? '' : 'disabled'}>← Previous move</button>
            <button type="button" class="btn btn-ghost btn-small" data-action="restart-walkthrough">↺ ${view.state.branch ? 'Restart walk' : 'Restart line'}</button>
          </div>
        </div>
      </div>
      ${
        inFeedback
          ? ''
          : `<div class="prompt-block">
              <h2>Your move</h2>
              <p><strong>${learnerSide}</strong> to play. Find the next move in this line.</p>
              <button type="button" class="btn btn-ghost" data-action="reveal-walkthrough">Reveal move</button>
            </div>`
      }
      ${renderMoveHistory(view.state)}
      <div class="panel-foot">
        <button type="button" class="link-btn" data-action="open-opening" data-opening="${escapeHtml(view.openingId)}">Leave walkthrough</button>
        <span>Walkthroughs do not change review due dates.</span>
      </div>
    </aside>
  </div>`;
}

function mountActiveBoard(): void {
  const host = app!.querySelector<HTMLElement>('#board-host');
  if (!host) return;

  if (view.name === 'review') {
    const card = currentReviewCard(view.session);
    if (!card || view.session.phase === 'complete') return;
    const inFeedback = view.session.phase === 'feedback';
    // Keep the learner's own wrong move on the board rather than the answer.
    const showingWrongMove =
      inFeedback &&
      view.session.correct === false &&
      !view.session.revealed &&
      !!view.session.attemptUci;
    const attemptFen = showingWrongMove ? fenAfterUci(card.fenBefore, view.session.attemptUci!) : null;
    const wrongNote = showingWrongMove ? commonWrongMove(card, view.session.attemptUci) : undefined;
    mountBoard(host, {
      fen: attemptFen ?? (inFeedback ? card.fenAfter : card.fenBefore),
      orientation: card.side === 'w' ? 'white' : 'black',
      interactive: !inFeedback && !grading,
      highlightUci: inFeedback ? (showingWrongMove ? view.session.attemptUci : card.uci) : null,
      highlightVariant: showingWrongMove ? 'mistake' : 'expected',
      commentSquares:
        inFeedback && view.commentFocus === 'current'
          ? extractSquareRefs(wrongNote ? wrongNote.explanation : card.explanation)
          : [],
      onMove: handleReviewMove,
    });
    return;
  }

  if (view.name === 'walkthrough' && view.state.phase !== 'complete') {
    const move = currentWalkthroughMove(view.state);
    const inFeedback = view.state.phase === 'feedback';
    const showingWrongMove = isShowingWrongAttempt(view.state);
    // The note the learner is reading: their own wrong-move note when the board
    // is showing their move, otherwise the line's rationale for the right one.
    const wrongNote = showingWrongMove && move ? commonWrongMove(move, view.state.attemptUci) : undefined;

    // Highlights are opt-in: only the comment the learner has actually clicked
    // marks up the board. With nothing selected the board stays clean.
    let commentSquares: string[] = [];
    if (view.commentFocus === 'current' && inFeedback && move) {
      commentSquares = extractSquareRefs(wrongNote ? wrongNote.explanation : move.explanation);
    } else if (view.commentFocus === 'yours' && view.lastMove) {
      commentSquares = extractSquareRefs(view.lastMove.explanation);
    } else if (view.commentFocus === 'opponent' && view.lastMove?.replyExplanation) {
      commentSquares = extractSquareRefs(view.lastMove.replyExplanation);
    }
    // While the learner is on the clock, mark the move the opponent just made:
    // it is already on the board, so without this it appears from nowhere.
    const previousMove = inFeedback ? undefined : previousWalkthroughMove(view.state);

    mountBoard(host, {
      fen: walkthroughBoardFen(view.state),
      orientation: view.learnerColor,
      interactive: !inFeedback,
      // In feedback, highlight the problem move the learner played rather than
      // the one they missed.
      highlightUci:
        inFeedback && move
          ? showingWrongMove
            ? view.state.attemptUci
            : move.uci
          : (previousMove?.uci ?? null),
      highlightVariant: inFeedback ? (showingWrongMove ? 'mistake' : 'expected') : 'last-move',
      commentSquares: [...new Set(commentSquares)],
      onMove: handleWalkthroughMove,
    });
  }
}

function render(): void {
  let content: string;
  if (view.name === 'home') {
    content = renderHome();
  } else if (view.name === 'opening') {
    content = renderOpeningView(view);
  } else if (view.name === 'review') {
    content = renderReview(view);
  } else if (view.name === 'mistakes') {
    content = renderMistakes();
  } else {
    content = renderWalkthrough(view);
  }

  app!.innerHTML = `<div class="app-shell${view.name === 'review' || view.name === 'walkthrough' ? ' is-study' : ''}">${renderNotice()}${content}</div>`;
  if (view.name === 'review' || view.name === 'walkthrough') {
    app!.querySelector('.view-top')?.classList.add('is-compact');
  }
  mountActiveBoard();
  mountActiveEvalBar();
  if (view.name === 'opening') applyLineFilters();
}

/** Attach the eval bar to the freshly rendered DOM and evaluate what is shown. */
function mountActiveEvalBar(): void {
  const root = app!.querySelector<HTMLElement>('#eval-bar');
  if (!root) return;

  const fen = activeBoardFen();
  const orientation = view.name === 'review'
    ? (currentReviewCard(view.session)?.side === 'w' ? 'white' : 'black')
    : view.name === 'walkthrough'
      ? view.learnerColor
      : 'white';

  evalBar.mount(root, orientation, fen ?? undefined);
  if (!fen) return;
  root.dataset.fen = fen;
  void evalBar.evaluate(fen);
}

app.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (!target || target.hasAttribute('disabled')) return;
  const action = target.dataset.action;

  switch (action) {
    case 'home':
      view = { name: 'home' };
      render();
      break;
    case 'open-opening': {
      const openingId = target.dataset.opening;
      if (openingId) openOpening(openingId);
      break;
    }
    case 'line-filter': {
      app!.querySelectorAll<HTMLElement>('.filter-chip').forEach((chip) => {
        const active = chip === target;
        chip.classList.toggle('is-active', active);
        chip.setAttribute('aria-pressed', String(active));
      });
      applyLineFilters();
      break;
    }
    case 'review-all':
      startReview(null);
      break;
    case 'review-opening': {
      const openingId = target.dataset.opening;
      if (openingId) startReview(openingId);
      break;
    }
    case 'walk-opening': {
      const openingId = target.dataset.opening;
      if (openingId) startBranchWalkthrough(openingId);
      break;
    }
    case 'walk-line': {
      const openingId = target.dataset.opening;
      const lineId = target.dataset.line;
      if (openingId && lineId) startWalkthrough(openingId, [lineId]);
      break;
    }
    case 'reveal-review':
      handleRevealReview();
      break;
    case 'reveal-walkthrough':
      handleRevealWalkthrough();
      break;
    case 'retry-walkthrough':
      handleRetryWalkthrough();
      break;
    case 'back-walkthrough':
      handleBackWalkthrough();
      break;
    case 'restart-walkthrough':
      handleRestartWalkthrough();
      break;
    case 'continue-walkthrough':
      handleContinueWalkthrough();
      break;
    case 'next-line':
      handleNextLine();
      break;
    case 'side': {
      const side = target.dataset.side;
      if (side === 'white' || side === 'black') handleSide(side);
      break;
    }
    case 'grade': {
      const grade = target.dataset.grade;
      if (grade === 'again' || grade === 'hard' || grade === 'good' || grade === 'easy') {
        void handleGrade(grade);
      }
      break;
    }
    case 'focus-comment': {
      const raw = target.dataset.focus;
      if (raw !== 'yours' && raw !== 'opponent' && raw !== 'current') break;
      if (view.name !== 'walkthrough' && view.name !== 'review') break;
      // Clicking the selected comment again clears it, so highlights can be
      // turned off without hunting for another control.
      const next = view.commentFocus === raw ? null : raw;
      view = { ...view, commentFocus: next };
      render();
      break;
    }
    case 'mistakes':
      view = { name: 'mistakes' };
      render();
      break;
    case 'export-mistakes':
      downloadMistakes();
      break;
    case 'send-mistakes':
      void sendMistakes();
      break;
    case 'clear-mistakes': {
      const confirmed = window.confirm(
        'Delete every recorded mistake on this device? Explanations already added to the app are not affected.',
      );
      if (!confirmed) break;
      try {
        clearMistakeLog(storage);
      } catch {
        // Ignore: the in-memory log is cleared regardless.
      }
      mistakeLog = emptyMistakeLog();
      notice = 'The mistake log has been cleared.';
      render();
      break;
    }
    case 'reset-progress':
      handleResetProgress();
      break;
    case 'dismiss-notice':
      notice = null;
      render();
      break;
  }
});

app.addEventListener('input', (event) => {
  if ((event.target as HTMLElement).id === 'line-search') applyLineFilters();
});

app.addEventListener('keydown', (event) => {
  if (event.key !== 'Enter' && event.key !== ' ') return;
  const card = (event.target as HTMLElement).closest<HTMLElement>('[data-action="focus-comment"]');
  if (!card) return;
  event.preventDefault();
  card.click();
});

render();
