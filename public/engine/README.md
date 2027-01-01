# Bundled chess engine

`stockfish-19-lite-single.js` and `stockfish-19-lite-single.wasm` are the
**lite, single-threaded** build of [Stockfish.js](https://github.com/nmrugg/stockfish.js)
19.0.2 by Nathan Rugg (Chess.com, LLC), from the [`stockfish`](https://www.npmjs.com/package/stockfish)
npm package.

- **Licence:** GNU GPL v3 — see `COPYING.txt` in this directory. The engine is
  distributed unmodified.
- **Why this build:** single-threaded means it does not need `SharedArrayBuffer`,
  so the plain `python3 -m http.server` behind this site works without the
  `Cross-Origin-Opener-Policy` / `Cross-Origin-Embedder-Policy` headers that the
  multi-threaded builds require. The full build's WASM is ~99 MB; this one is
  ~1.8 MB.
- **Strength:** the "lite" build uses a smaller neural net. It is still far
  stronger than any human, which is all an opening-trainer eval bar needs.

## Updating

```bash
npm pack stockfish@<version>
tar -xzf stockfish-<version>.tgz package/bin/stockfish-<v>-lite-single.js \
    package/bin/stockfish-<v>-lite-single.wasm package/Copying.txt
cp package/bin/* public/engine/ && cp package/Copying.txt public/engine/
```

Then update the filename in `src/lib/engine.ts` (`engineUrl()`).

The engine is only fetched when the learner switches the eval bar on
(double-tap the board, press `e`, or use the Eval button), so a normal page load
stays at ~100 KB of JS.
