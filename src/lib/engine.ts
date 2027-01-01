/**
 * Thin wrapper around the bundled Stockfish 19 (lite, single-threaded) WASM
 * engine. Single-threaded on purpose: it runs without SharedArrayBuffer, so the
 * static server needs no Cross-Origin-Opener / Embedder-Policy headers.
 *
 * The engine is only started when the learner asks for an evaluation; nothing
 * is fetched on page load.
 */

/** Resolved lazily so this module can be imported outside a browser (tests). */
function engineUrl(): string {
  return new URL('engine/stockfish-19-lite-single.js', document.baseURI).href;
}

export interface EngineScore {
  /** Centipawns from White's point of view. Positive favours White. */
  cp: number;
  /** Set when a forced mate is found: positive mates for White, negative Black. */
  mate: number | null;
  depth: number;
}

export interface EvalHandle {
  evaluate(fen: string, depth: number): Promise<EngineScore>;
  cancel(): void;
  terminate(): void;
}

interface Job {
  fen: string;
  depth: number;
  resolve: (score: EngineScore) => void;
  reject: (error: Error) => void;
}

/** Stockfish reports scores from the side to move; convert to White's view. */
function toWhitePerspective(score: { cp?: number; mate?: number }, fen: string): EngineScore {
  const sign = fen.split(' ')[1] === 'b' ? -1 : 1;
  if (typeof score.mate === 'number') return { cp: 0, mate: score.mate * sign, depth: 0 };
  return { cp: (score.cp ?? 0) * sign, mate: null, depth: 0 };
}

/**
 * One evaluation runs at a time. Requests made while the engine is starting or
 * busy are queued, and only the newest one is kept — an out-of-date position is
 * never worth searching, and dropping it keeps a hung promise impossible.
 */
export function createEngine(): EvalHandle {
  const worker = new Worker(engineUrl());
  let ready = false;
  let active: Job | null = null;
  let queued: Job | null = null;
  let latest: EngineScore | null = null;
  let currentDepth = 0;
  let activeFen = '';
  let terminated = false;

  const send = (command: string) => {
    if (!terminated) worker.postMessage(command);
  };

  function runNext(): void {
    if (!ready || active || !queued || terminated) return;
    const job = queued;
    queued = null;
    active = job;
    activeFen = job.fen;
    latest = null;
    currentDepth = 0;
    send('stop');
    send(`position fen ${job.fen}`);
    send(`go depth ${job.depth}`);
  }

  function finish(job: Job, score: EngineScore): void {
    if (active === job) {
      active = null;
      latest = null;
    }
    job.resolve(score);
    runNext();
  }

  worker.onmessage = (event: MessageEvent) => {
    const line = typeof event.data === 'string' ? event.data : String(event.data?.data ?? '');
    if (!line) return;

    if (line === 'uciok') {
      send('setoption name Threads value 1');
      send('setoption name Hash value 16');
      send('isready');
      return;
    }

    if (line === 'readyok') {
      ready = true;
      runNext();
      return;
    }

    const info = /^info .*?depth (\d+).*?score (cp|mate) (-?\d+)/.exec(line);
    if (info && active) {
      currentDepth = Number(info[1]);
      const parsed = toWhitePerspective(
        info[2] === 'mate' ? { mate: Number(info[3]) } : { cp: Number(info[3]) },
        activeFen,
      );
      parsed.depth = currentDepth;
      latest = parsed;
      return;
    }

    if (line.startsWith('bestmove') && active) {
      const job = active;
      finish(job, latest ?? { cp: 0, mate: null, depth: currentDepth });
    }
  };

  worker.onerror = () => {
    const error = new Error('Engine failed to load');
    if (active) active.reject(error);
    if (queued) queued.reject(error);
    active = null;
    queued = null;
  };

  send('uci');

  return {
    evaluate(fen: string, depth: number): Promise<EngineScore> {
      return new Promise((resolve, reject) => {
        // Supersede any queued-but-not-started request.
        if (queued) queued.reject(new Error('superseded'));
        queued = { fen, depth, resolve, reject };
        runNext();
      });
    },
    cancel() {
      if (queued) queued.reject(new Error('cancelled'));
      queued = null;
      if (active) {
        active.reject(new Error('cancelled'));
        active = null;
      }
      send('stop');
    },
    terminate() {
      terminated = true;
      if (queued) queued.reject(new Error('terminated'));
      if (active) active.reject(new Error('terminated'));
      queued = null;
      active = null;
      worker.terminate();
    },
  };
}

/** Map a score to the usual -6..+6 bar range. Mates compress toward the ends. */
export function scoreToBarValue(score: EngineScore): number {
  if (score.mate !== null) {
    const sign = Math.sign(score.mate) || 1;
    const steps = Math.min(Math.abs(score.mate), 6);
    // A faster mate is more decisive, but never leaves the bar's range.
    return sign * (6 - (steps - 1) * 0.1);
  }
  const clamped = Math.max(-10, Math.min(10, score.cp / 100));
  // Sigmoid keeps small edges readable without letting +9 flatten the bar.
  return (2 / (1 + Math.exp(-clamped / 3)) - 1) * 6;
}

/** Human label such as "+0.41", "M3" or "0.00". Never wider than a few chars. */
export function formatScore(score: EngineScore): string {
  if (score.mate !== null) {
    if (score.mate === 0) return '#';
    return `M${Math.abs(score.mate)}`;
  }
  const pawns = score.cp / 100;
  if (Math.abs(pawns) < 0.05) return '0.00';
  // Decisive scores are capped: "+9.9" reads better beside a square board than
  // "+12.00", which is also wider than the bar's readout.
  const capped = Math.max(-9.9, Math.min(9.9, pawns));
  return `${capped > 0 ? '+' : '−'}${Math.abs(capped).toFixed(2)}`;
}
