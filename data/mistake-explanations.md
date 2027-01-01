# Mistake explanations

Notes written for moves a real player actually got wrong, as opposed to the
common traps authored into the PGN comments.

`build-openings.mjs` merges this file into each move's `wrongMoves` array, so a
compiled entry shows up in the app as a "Why `<move>` falls short" note the
moment that move is played.

## The loop

1. Play the trainer. Wrong moves are recorded in the browser
   (`localStorage`, key `chess-opening-trainer:mistakes:v1`).
2. Home → **Mistake log** → **Export log**. That downloads
   `chess-mistakes-<date>.json`.
3. Turn the export into notes:

   ```bash
   npm run enrich -- ~/Downloads/chess-mistakes-2027-01-02.json
   npm run build && sudo systemctl restart chessopenings
   ```

`enrich-mistakes.mjs` uses the bundled Stockfish engine to compare the move
played against the repertoire move and writes a factual note (pawn cost, the
evaluation either side of the move, and the best reply). It refuses to write an
entry for a move that is illegal in that position, that is the correct move, or
that a PGN comment already covers.

Add `--llm` to have a local OpenAI-compatible model (Ollama by default) rewrite
the facts into prose. On CPU this takes about a minute per note, and small
models drop detail — the engine-only note is usually better. To point it at a
different backend:

```bash
LLM_BASE_URL=http://127.0.0.1:11434/v1 LLM_MODEL=qwen3.5:9b npm run enrich -- export.json --llm
# or a hosted endpoint (needs a key):
LLM_BASE_URL=https://api.example.com/v1 LLM_MODEL=some-model LLM_API_KEY=… npm run enrich -- export.json --llm
```

`--dry-run` prints what would be written without touching the file.

## Entry shape

```json
{
  "lineId": "italian-game/classical-bg5-pin",
  "ply": 1,
  "uci": "a2a3",
  "san": "a3",
  "explanation": "a3 gives up about 0.4 pawns compared with e4: …",
  "source": "engine",
  "lossPawns": 0.42,
  "seen": 1
}
```

`lineId`, `ply`, `uci` and `explanation` are required by the build, which
validates every entry — a bad reference fails `npm run build` rather than
silently shipping a note on the wrong move. `san`, `source`, `lossPawns` and
`seen` are informational; `san` is recomputed from the position at build time.

Entries are additive and idempotent: re-running `enrich` against the same export
skips anything already present, so it is safe to run on a growing pile of
exports.

## Why not fully automatic yet

Recording happens in the browser and the app is a static site, so nothing can
reach this file without either a manual export or a small upload endpoint on the
server. See the deployment notes for the current arrangement.
