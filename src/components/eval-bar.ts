import type { Color } from '../data/types';
import { createEngine, formatScore, scoreToBarValue, type EngineScore } from '../lib/engine';

const DEPTH = 14;

/**
 * Vertical evaluation bar shown beside the board.
 *
 * Always on: whatever position the board shows is evaluated automatically. The
 * WASM engine is downloaded the first time a bar is mounted; results are cached
 * per FEN so revisiting a position is instant.
 */
export class EvalBar {
  private engine: ReturnType<typeof createEngine> | null = null;
  private readonly cache = new Map<string, EngineScore>();
  /** FEN the bar is currently showing, so stale results are ignored. */
  private shownFen: string | null = null;
  private root: HTMLElement | null = null;
  private fill: HTMLElement | null = null;
  private label: HTMLElement | null = null;
  private meta: HTMLElement | null = null;

  mount(root: HTMLElement, orientation: Color, fen?: string): void {
    this.root = root;
    this.fill = root.querySelector<HTMLElement>('[data-eval-fill]');
    this.label = root.querySelector<HTMLElement>('[data-eval-label]');
    this.meta = root.querySelector<HTMLElement>('[data-eval-meta]');
    root.dataset.orientation = orientation;
    if (fen) this.shownFen = fen;

    // Restore whatever is already known for this position instead of flickering.
    const known = fen ? this.cache.get(fen) : undefined;
    if (known) this.paint(known);
    else this.paintPending();
  }

  /** Evaluate `fen`. Cheap and safe to call on every render. */
  async evaluate(fen: string): Promise<void> {
    if (!this.fill) return;

    const cached = this.cache.get(fen);
    if (cached) {
      this.paint(cached);
      return;
    }

    // Only show "thinking" when this position has nothing to show yet.
    const keepPrevious = this.shownFen && this.cache.has(this.shownFen);
    if (!keepPrevious) this.paintPending();
    this.engine ??= createEngine();

    this.shownFen = fen;
    try {
      const score = await this.engine.evaluate(fen, DEPTH);
      this.cache.set(fen, score);
      // A newer position may have been requested while this was searching.
      if (this.shownFen !== fen) return;
      this.paint(score);
    } catch {
      // Superseded requests are expected; only real failures show.
      if (this.shownFen !== fen) return;
      this.paintError();
    }
  }

  /** Re-attach to a freshly rendered DOM (the app re-renders innerHTML). */
  reattach(root: HTMLElement, fen: string): void {
    const orientation = (root.dataset.orientation as Color | undefined) ?? 'white';
    this.mount(root, orientation, fen);
    const known = this.cache.get(fen);
    if (known) this.paint(known);
    else void this.evaluate(fen);
  }

  private paintPending(): void {
    this.root?.classList.add('is-thinking');
    if (this.label) {
      this.label.textContent = '…';
      this.label.hidden = false;
      this.label.dataset.leader = 'equal';
    }
    if (this.meta) this.meta.textContent = 'thinking';
  }

  private paintError(): void {
    this.root?.classList.remove('is-thinking');
    if (this.meta) this.meta.textContent = 'unavailable';
  }

  private paint(score: EngineScore): void {
    this.root?.classList.remove('is-thinking');
    const whiteAhead = score.mate !== null ? score.mate > 0 : score.cp > 0;
    const equal = score.mate === null && Math.abs(score.cp) < 5;
    const leader = equal ? 'equal' : whiteAhead ? 'white' : 'black';

    // scoreToBarValue returns -6..+6; map to a 0..100% fill from the bottom.
    const fraction = (scoreToBarValue(score) + 6) / 12;
    this.fill?.style.setProperty('--eval-fill', `${(fraction * 100).toFixed(1)}%`);

    if (this.label) {
      this.label.textContent = formatScore(score);
      this.label.hidden = false;
      this.label.dataset.leader = leader;
    }
    if (this.meta) this.meta.textContent = `d${score.depth}`;
    if (this.root) this.root.dataset.leader = leader;
  }

  destroy(): void {
    this.engine?.terminate();
    this.engine = null;
    this.cache.clear();
  }
}
