import type { Color } from '../data/types';
import { createEngine, formatScore, scoreToBarValue, type EngineScore } from '../lib/engine';

const DEPTH = 14;

/** Where the on/off choice is remembered between visits. */
export interface EvalPrefs {
  load(): boolean | null;
  save(enabled: boolean): void;
}

/**
 * Vertical evaluation bar shown beside the board.
 *
 * On by default: the bar evaluates whatever position is displayed without being
 * asked. The Eval button switches it off, and that choice is remembered. The
 * WASM engine is only downloaded the first time a bar is shown; results are
 * cached per FEN so revisiting a position is instant.
 */
export class EvalBar {
  private engine: ReturnType<typeof createEngine> | null = null;
  private readonly cache = new Map<string, EngineScore>();
  private enabled: boolean;
  private requestId = 0;
  /** FEN the bar is currently showing, so stale results are ignored. */
  private shownFen: string | null = null;
  private root: HTMLElement | null = null;
  private fill: HTMLElement | null = null;
  private label: HTMLElement | null = null;
  private meta: HTMLElement | null = null;
  private toggle: HTMLButtonElement | null = null;

  constructor(
    private readonly onStateChange: () => void,
    private readonly prefs: EvalPrefs,
  ) {
    // On unless the learner has explicitly switched it off before.
    this.enabled = this.prefs.load() ?? true;
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  mount(root: HTMLElement, toggle: HTMLButtonElement, orientation: Color, fen?: string): void {
    this.root = root;
    this.toggle = toggle;
    this.fill = root.querySelector<HTMLElement>('[data-eval-fill]');
    this.label = root.querySelector<HTMLElement>('[data-eval-label]');
    this.meta = root.querySelector<HTMLElement>('[data-eval-meta]');
    root.dataset.orientation = orientation;
    this.syncToggle();
    if (fen) this.shownFen = fen;

    // Restore whatever is already known for this position instead of a blank bar.
    if (!this.enabled) {
      this.paintIdle();
      return;
    }
    const known = fen ? this.cache.get(fen) : undefined;
    if (known) this.paint(known);
    else this.paintPending();
  }

  togglePower(): void {
    this.enabled = !this.enabled;
    if (!this.enabled) {
      this.requestId += 1;
      this.shownFen = null;
      this.engine?.cancel();
    }
    // Remember the choice so a deliberately switched-off bar stays off.
    try {
      this.prefs.save(this.enabled);
    } catch {
      // A storage backend that refuses writes just means no remembered choice.
    }
    this.onStateChange();
  }

  /** Evaluate `fen` if the bar is on. Cheap and safe to call on every render. */
  async evaluate(fen: string): Promise<void> {
    if (!this.enabled || !this.fill) return;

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
      // Superseded or cancelled requests are expected; only real failures show.
      if (this.shownFen !== fen) return;
      this.paintError();
    }
  }

  /** Re-attach to a freshly rendered DOM (the app re-renders innerHTML). */
  reattach(root: HTMLElement, toggle: HTMLButtonElement, fen: string): void {
    const orientation = (root.dataset.orientation as Color | undefined) ?? 'white';
    this.mount(root, toggle, orientation);
    const known = this.cache.get(fen);
    if (known) this.paint(known);
    else if (this.enabled) {
      this.paintPending();
      void this.evaluate(fen);
    } else {
      this.paintIdle();
    }
  }

  private syncToggle(): void {
    if (!this.toggle) return;
    this.toggle.classList.toggle('is-on', this.enabled);
    this.toggle.setAttribute('aria-pressed', String(this.enabled));
    this.toggle.title = this.enabled ? 'Turn the engine evaluation off' : 'Turn the engine evaluation on';
    const text = this.toggle.querySelector<HTMLElement>('[data-eval-toggle-text]');
    if (text) text.textContent = this.enabled ? 'Eval on' : 'Eval off';
  }

  private paintIdle(): void {
    this.fill?.style.setProperty('--eval-fill', '50%');
    if (this.label) {
      this.label.textContent = '—';
      this.label.hidden = false;
      this.label.dataset.leader = 'equal';
    }
    if (this.meta) this.meta.textContent = 'off';
    this.root?.classList.remove('is-thinking');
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
