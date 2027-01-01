# Opening Lines — Chess Opening Trainer

A static, browser-only chess opening trainer with two complementary study modes:

- **Guided walkthroughs** — replay an opening line move by move, quiz yourself on each move for your chosen colour, and see an explanation of the idea behind the move after every attempt or reveal.
- **Spaced review** — review due opening positions with FSRS scheduling, attempt the move on a board, reveal the expected move and its explanation, then grade your recall as Again, Hard, Good, or Easy.

No account, backend, or network connection is required after the static assets load. Progress is saved in the browser's `localStorage`.

## Quick start

Requires Node.js 24 or newer (developed and tested on Node 26).

```bash
npm install
npm run dev        # start the Vite dev server
npm run build      # type-check, generate data, and build static files to dist/
npm run preview    # serve the production build locally
npm test           # generator + unit tests (Vitest)
npm run test:e2e   # build and run browser tests (Playwright Chromium)
```

If Playwright browsers are not installed yet:

```bash
npx playwright install chromium
```

`npm run generate` rebuilds `src/data/openings.generated.json` from the PGN sources. It runs automatically before `dev`, `build`, and `test`.

## Study modes

### Guided walkthroughs

From the home page, choose an opening card and select **View lines**. The opening page lets you search lines by name or description and filter by **All**, **Not walked**, or **Walked**. From there, choose **Walk this line** for a single named line, or **Walk all lines** for the whole opening.

- The app plays the opponent's moves automatically and stops at every move for your colour. After a correct move, the opponent's reply is applied immediately — there is no Next move button or pause — and the previous-move note shows your move and the opponent's reply in separate colour-coded cards, each with its own explanation.
- Select a piece and its destination square to attempt the move.
- Correctness feedback, the expected move, and its curated explanation are shown before you continue.
- Chess squares mentioned in explanations are highlighted both in the text and on the board: light chips/rings for squares holding a White piece, dark for a Black piece, and dashed green for empty squares.
- You can **Try again** after a wrong move, or **Reveal move** if you are stuck. If the wrong move is a curated common mistake, a **Why … falls short** note explains that specific mistake; otherwise you get the generic feedback plus the correct move's explanation.
- **← Previous move** rewinds to the previous decision point so you can retry it, and **↺ Restart line** resets the current line (including its mistake count). Both remain available on the final-move screen.
- The last move stays on screen with its explanation, a **Line complete** indicator and a **Next line** button — there is no separate completion screen to skip past.
- Switch **Practice as White/Black** to replay the line for the other side.
- Completing a line stores a local completion record and best mistake count. It does **not** change spaced-repetition due dates.

### Spaced review

Spaced review only starts with lines you have explored. Completing a line walkthrough unlocks that line's positions as new review cards; cards from unwalked lines are not due yet. Any cards that already have an SRS schedule remain available, so existing progress is preserved.

Due cards are scheduled with `ts-fsrs` using FSRS-7 defaults and a 90% desired retention. Review sessions take up to 20 due cards at a time; any remaining due cards stay available for the next session.

- Attempt the move on the board (or reveal the answer).
- Read the expected move and the explanation.
- Use **Explore this line** on any review card to jump to that line’s walkthrough if you want to revisit the ideas.
- Grade your recall as **Again**, **Hard**, **Good**, or **Easy**. The grade updates the card's FSRS schedule and saves immediately.
- You can review all openings from the home page or review an opening's due cards from its card or line page.
- **Reset progress** clears both review schedules and walkthrough completion records after confirmation.

## Current repertoire

The starter catalogue contains **3 openings, 32 lines, and 571 review cards**. All moves in every line have curated explanations.

### Italian Game — 10 lines

- Classical Variation: Bg5 Pin
- Evans Gambit: Accepted
- Evans Gambit: Declined
- Four Knights Game: Italian Variation
- Two Knights Defense: Fried Liver Attack
- Giuoco Pianissimo
- Giuoco Piano: Main Line
- Hungarian Defense
- Two Knights Defense: Quiet Line 4.d3
- Two Knights Defense: Main Line

### London System — 10 lines

- ...Bg4 Pin
- Bishop Exchange
- Dutch Setup
- Early ...c5 Variation
- Exchange on d4
- King's Indian Setup
- Main Line with ...Re8
- Main Line
- ...Qb6 and ...Bf5 Setup
- Queen's Indian Setup

### Sicilian Defense — 12 lines

- Alapin Variation
- Classical: Richter-Rauzer
- Closed Sicilian
- Dragon: Yugoslav Attack
- Kan Variation
- Najdorf: Classical Variation
- Najdorf: English Attack
- Rossolimo Variation
- Scheveningen Variation
- Smith-Morra Gambit
- Sveshnikov Variation
- Taimanov Variation

## Adding or editing openings

Opening data lives in `data/openings/`:

```text
data/openings/
  italian-game/
    opening.json
    giuoco-piano.pgn
    two-knights.pgn
    ... (8 more .pgn lines)
  london-system/
    opening.json
    main-line.pgn
    kings-indian-setup.pgn
    ... (8 more .pgn lines)
  sicilian-defense/
    opening.json
    najdorf-english-attack.pgn
    sveshnikov.pgn
    ... (10 more .pgn lines)
```

Each opening card on the home page is a summary only; all of its lines are shown on the opening detail page with search and walked-status filters.

### `opening.json`

```json
{
  "id": "italian-game",
  "name": "Italian Game",
  "description": "A short description shown on the home page."
}
```

The `id` must match the folder name.

### PGN lines

Each `.pgn` file is one fixed line (mainline only). Put the line name in a header and attach a `{curly-brace comment}` immediately after **every move** — the build rejects a line if any move lacks an explanation.

```pgn
[Line "Giuoco Piano: Main Line"]
[LearnerColor "white"]
[Source "Optional source or attribution"]
[Description "Shown as the line summary during walkthroughs."]

1. e4 { Claims the centre and opens lines for the king's bishop and queen. }
1... e5 { Mirrors White's central claim and opens the f8 bishop. }
2. Nf3 { Develops a knight and attacks e5, forcing Black to respond. | Wrong g1e2: Retreating the knight makes it passive and leaves the centre uncontested. }
2... Nc6 { Defends e5 with a developing move and contests d4. }
```

Optional common-wrong-move notes follow the main explanation after a pipe: `| Wrong e2e3: explanation`. Use a legal UCI or SAN move that differs from the line move. The build validates these notes, and the app only shows the matching note when the learner actually plays that move.

Rules enforced by `scripts/build-openings.mjs`:

- SAN moves must be legal from the current position (`chess.js` validates every move).
- Every move needs a non-empty explanatory comment.
- Wrong-move notes must be legal in the position, differ from the correct move, not repeat, and use the `Wrong <move>: explanation` format.
- Each line needs at least two moves.
- PGN variations `(...)` are not supported; create a separate `.pgn` file for each line.
- `LearnerColor` is `white` or `black` and sets the default side for walkthroughs.

The build turns each line into a walkthrough sequence and one review card per ply. Card IDs are deterministic (`<opening>/<line>#<ply>`), so adding another line does not disturb existing card schedules.

Explanations are curated repertoire guidance from the line notes, not runtime engine analysis. The app presents them as notes for the chosen line rather than claims of an engine-certified objective best move.

Line descriptions and key move notes were cross-checked against public opening guides found via web search; the sources and planning themes are listed in [`data/openings/SOURCES.md`](data/openings/SOURCES.md). Comments on move-order choices explain why a line deviates from the standard or an alternative order — for example why White plays Bf4 before e3, why Nd2 comes before Nf3 in one London line but not another, or why ...e6 or ...b5 must precede a bishop move.

## Static deployment

`npm run build` outputs a self-contained static site in `dist/` with relative asset paths (`base: './'`), so it can be hosted on GitHub Pages, Cloudflare Pages, Netlify, S3, or any static web server without server-side code. Upload the contents of `dist/`. No runtime API or external network requests are made.

## Project layout

```text
data/openings/                 PGN lines + opening metadata
data/openings/SOURCES.md       Public opening guides consulted for key plans
scripts/build-openings.mjs     PGN parser, validation, generated data
src/data/types.ts              Shared data types
src/data/openings.generated.json  Generated at build time (checked in for convenience)
src/lib/scheduler.ts           ts-fsrs adapter and browser-safe schedule cards
src/lib/review-queue.ts        Due-card filtering, ordering, session limits
src/lib/review-session.ts      Spaced-review state machine
src/lib/walkthrough-session.ts Walkthrough state machine + auto opponent moves
src/lib/progress-store.ts      Versioned localStorage persistence + corrupt-data recovery
src/components/board.ts        Accessible click-to-move chessboard
src/main.ts                    App views, rendering, event handling
src/style.css                  Responsive styling
tests/                         Vitest unit tests
tests/e2e/app-flow.spec.ts     Playwright browser tests
```

## Known limitations

- Progress is local to one browser profile; there is no sync or export/import yet.
- A walkthrough follows a fixed line rather than a branching repertoire tree.
- SRS reviews include every move in a line (both colours), while walkthroughs default to the line's `LearnerColor` and can be switched.
- Multiple accepted moves are not supported per position; the PGN move is the target.
- The included 32-line Italian Game, London System, and Sicilian Defense repertoire is a curated starter catalogue and should be reviewed by you before relying on it as complete opening theory.
