import { expect, test, type Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import path from 'node:path';

interface WrongMove {
  uci: string;
  san: string;
  explanation: string;
}

interface MoveRecord {
  ply: number;
  side: 'w' | 'b';
  san: string;
  uci: string;
  explanation: string;
  wrongMoves?: WrongMove[];
}

interface LineRecord {
  id: string;
  name: string;
  learnerColor: 'white' | 'black';
  moves: MoveRecord[];
}

interface OpeningRecord {
  id: string;
  name: string;
  lines: LineRecord[];
}

interface Catalog {
  openings: OpeningRecord[];
  cards: Array<{
    id: string;
    openingId: string;
    lineId: string;
    lineName: string;
    side: 'w' | 'b';
    san: string;
    uci: string;
    explanation: string;
  }>;
}

const catalog = JSON.parse(
  readFileSync(path.resolve('src/data/openings.generated.json'), 'utf8'),
) as Catalog;

async function playMove(page: Page, uci: string): Promise<void> {
  await page.locator(`[data-square="${uci.slice(0, 2)}"]`).click();
  await page.locator(`[data-square="${uci.slice(2, 4)}"]`).click();
}

async function completeLearnerMoves(page: Page, line: LineRecord): Promise<void> {
  const learnerSide = line.learnerColor === 'white' ? 'w' : 'b';
  const learnerMoves = line.moves.filter((move) => move.side === learnerSide);
  for (const [moveIndex, move] of learnerMoves.entries()) {
    const isLastMove = moveIndex === learnerMoves.length - 1;
    await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
    await playMove(page, move.uci);
    if (isLastMove) {
      // The final move stays on screen with its explanation and completion indicator.
      await expect(page.locator('.feedback')).toBeVisible();
      await expect(page.locator('.expected-move')).toContainText(move.san);
      await expect(page.locator('.explanation')).toContainText(move.explanation);
      await expect(page.locator('.line-complete-banner')).toBeVisible();
      break;
    }
    // Correct non-final moves advance immediately; no feedback screen interrupts.
    await expect(page.locator('.feedback')).toHaveCount(0);
    await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
    await expect(page.locator('.last-move-card--yours')).toContainText(move.explanation);
    await expect(page.locator('.last-move-card--opponent')).toBeVisible();
  }
}

test('home page lists openings and a walkthrough prompts for the next move with an explanation', async ({ page }) => {
  const pageErrors: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  await expect(page.getByRole('heading', { name: /Learn the lines/i })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: /^Italian Game/ })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: /^London System/ })).toBeVisible();
  await expect(page.getByRole('heading', { level: 3, name: /^Sicilian Defense/ })).toBeVisible();
  await expect(page.getByText('cards due now')).toBeVisible();
  await expect(page.locator('.stat-number').first()).toHaveText('0');
  await expect(page.getByRole('button', { name: 'Nothing due yet' })).toBeDisabled();
  await expect(page.getByText('Walk a line to unlock its cards for spaced review.')).toBeVisible();

  const italianOpening = catalog.openings.find((opening) => opening.id === 'italian-game');
  if (!italianOpening) throw new Error('Missing Italian Game test data');

  await page.locator('.opening-card').first().getByRole('button', { name: 'View lines' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Italian Game' })).toBeVisible();
  await expect(page.locator('#line-visibility')).toHaveText(
    `Showing ${italianOpening.lines.length} of ${italianOpening.lines.length} lines`,
  );

  // Search and walked-status filters narrow the line list.
  await page.locator('#line-search').fill('Fried Liver Attack');
  await expect(page.locator('#line-visibility')).toHaveText(
    `Showing 1 of ${italianOpening.lines.length} lines`,
  );
  await expect(page.locator('.line-item:visible')).toContainText('Fried Liver Attack');
  await page.locator('#line-search').fill('');
  await page.locator('.filter-chip[data-filter="walked"]').click();
  await expect(page.locator('#line-visibility')).toHaveText(
    `Showing 0 of ${italianOpening.lines.length} lines`,
  );
  await expect(page.locator('#line-empty')).toBeVisible();
  await page.locator('.filter-chip[data-filter="all"]').click();
  await expect(page.locator('#line-visibility')).toHaveText(
    `Showing ${italianOpening.lines.length} of ${italianOpening.lines.length} lines`,
  );

  const giuocoRow = page.locator('.line-item', {
    has: page.getByRole('heading', { name: 'Giuoco Piano: Main Line', exact: true }),
  });
  await giuocoRow.getByRole('button', { name: 'Walk this line' }).click();

  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
  await expect(page.getByText('White to play. Find the next move in this line.')).toBeVisible();
  await expect(page.locator('.board-grid')).toBeVisible();

  await playMove(page, 'e2e4');
  // The correct move and the opponent's reply advance immediately.
  await expect(page.locator('.feedback')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Next move' })).toHaveCount(0);
  await expect(page.locator('.last-move-card--yours')).toContainText('Your move');
  await expect(page.locator('.last-move-card--yours')).toContainText('e4');
  await expect(page.locator('.last-move-card--yours')).toContainText('Claims the centre and opens lines');
  await expect(page.locator('.last-move-card--opponent')).toContainText("Opponent's reply");
  await expect(page.locator('.last-move-card--opponent')).toContainText('e5');
  const giuocoLine = italianOpening.lines.find((candidate) => candidate.name === 'Giuoco Piano: Main Line');
  if (!giuocoLine) throw new Error('Missing Giuoco Piano test line');
  await expect(page.locator('.last-move-card--opponent')).toContainText(giuocoLine.moves[1].explanation);
  // Square mentions are highlighted in the comment and on the board by occupant colour.
  await expect(
    page.locator('.last-move-card--opponent .square-ref--black').filter({ hasText: /^f8$/ }),
  ).toBeVisible();
  await expect(
    page.locator('.last-move-card--yours .square-ref--empty').filter({ hasText: /^d5$/ }),
  ).toBeVisible();
  await expect(page.locator('.square[data-square="f8"]')).toHaveClass(/is-comment-ref--black/);
  await expect(page.locator('.square[data-square="d5"]')).toHaveClass(/is-comment-ref--empty/);
  await expect(page.locator('.move-history')).toContainText('e5');

  // Previous move rewinds to the prior decision point; Restart line resets the attempt.
  const previousButton = page.getByRole('button', { name: /Previous move/ });
  const restartButton = page.getByRole('button', { name: /Restart line/ });
  await expect(previousButton).toBeEnabled();
  await previousButton.click();
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
  await expect(page.locator('.last-move-note')).toHaveCount(0);
  await expect(previousButton).toBeDisabled();
  await expect(page.locator('.move-history')).toContainText('The line starts with your move.');
  await playMove(page, 'e2e4');
  await expect(page.locator('.last-move-card--opponent')).toContainText('e5');

  // A revealed move still shows the explanation and counts as a mistake.
  await page.getByRole('button', { name: 'Reveal move' }).click();
  await expect(page.locator('.feedback')).toContainText('Move revealed');
  await expect(page.locator('.expected-move')).toContainText('Nf3');
  await expect(page.locator('.explanation')).toContainText('Develops a knight toward the centre');
  await expect(
    page.locator('.feedback .square-ref--black').filter({ hasText: /^e5$/ }),
  ).toBeVisible();
  await expect(page.locator('.square[data-square="e5"]')).toHaveClass(/is-comment-ref--black/);
  await expect(page.locator('.move-progress')).toContainText('1 mistake');
  await page.getByRole('button', { name: 'Continue' }).click();

  await restartButton.click();
  await expect(page.getByText('White to play. Find the next move in this line.')).toBeVisible();
  await expect(page.locator('.move-progress')).toContainText('Your moves: 0 / 11');
  await expect(page.locator('.move-progress')).not.toContainText('mistake');
  await expect(page.locator('.last-move-note')).toHaveCount(0);
  await expect(previousButton).toBeDisabled();
  await expect(page.locator('.move-history')).toContainText('The line starts with your move.');

  // Switching who is practising replays the line from the start for the other side.
  await page.getByRole('button', { name: 'Black', exact: true }).click();
  await expect(page.getByText('Black to play. Find the next move in this line.')).toBeVisible();
  await expect(page.locator('.move-progress')).toContainText('Your moves: 0 / 11');

  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await page.getByRole('button', { name: 'Reveal move' }).click();
  await expect(page.locator('.expected-move')).toContainText('e5');

  expect(pageErrors).toEqual([]);
});

test('walking every line of an opening records completion without touching review schedules', async ({ page }) => {
  await page.goto('/');

  const opening = catalog.openings.find((candidate) => candidate.id === 'italian-game');
  if (!opening || opening.lines.length < 2) throw new Error('Missing Italian Game test data');
  const line = opening.lines[0];
  const nextLine = opening.lines[1];

  await page.locator('.opening-card').first().getByRole('button', { name: 'View lines' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Italian Game' })).toBeVisible();
  await page.getByRole('button', { name: 'Walk all lines' }).click();
  await expect(page.locator('.counter')).toContainText('Line 1');
  await expect(page.getByRole('heading', { level: 1, name: line.name })).toBeVisible();

  // Exercise a wrong attempt and Try again before completing the line cleanly.
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
  await playMove(page, 'e2e3');
  await expect(page.locator('.feedback')).toContainText('Not quite');
  await expect(page.locator('.expected-move')).toContainText('e4');
  const firstWrong = line.moves[0].wrongMoves?.[0];
  if (!firstWrong) throw new Error('Missing curated wrong move for test line');
  expect(firstWrong.uci).toBe('e2e3');
  await expect(page.locator('.wrong-move-note')).toContainText(`Why ${firstWrong.san} falls short`);
  await expect(page.locator('.wrong-move-note')).toContainText(firstWrong.explanation);
  await expect(page.getByRole('button', { name: 'Try again' })).toBeVisible();
  await page.getByRole('button', { name: 'Try again' }).click();
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();

  await completeLearnerMoves(page, line);
  const lastLearnerMove = line.moves.filter(
    (move) => move.side === (line.learnerColor === 'white' ? 'w' : 'b'),
  ).slice(-1)[0];
  if (!lastLearnerMove) throw new Error('Missing final learner move');
  await expect(page.locator('.line-complete-banner')).toContainText('Line complete');
  await expect(page.locator('.line-complete-banner')).toContainText('1 mistake along the way');
  await expect(page.locator('.feedback')).toBeVisible();
  await expect(page.locator('.feedback .explanation')).toContainText(lastLearnerMove.explanation);
  await expect(page.getByRole('button', { name: `Next line: ${nextLine.name}` })).toBeVisible();

  const savedAfterLine = await page.evaluate(() => JSON.parse(localStorage.getItem('chess-opening-trainer:v1') ?? '{}'));
  expect(savedAfterLine.schedules).toEqual({});
  expect(savedAfterLine.walkthroughs[line.id]).toMatchObject({ completed: true });

  await page.getByRole('button', { name: `Next line: ${nextLine.name}` }).click();
  await expect(page.locator('.counter')).toContainText('Line 2');
  await expect(page.getByRole('heading', { level: 1, name: nextLine.name })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();

  await page.getByRole('button', { name: '← Back to Italian Game' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Italian Game' })).toBeVisible();
  await page.locator('.filter-chip[data-filter="walked"]').click();
  await expect(page.locator('#line-visibility')).toContainText(`Showing 1 of ${opening.lines.length} lines`);
  const walkedRow = page.locator('.line-item:visible', {
    has: page.getByRole('heading', { name: line.name, exact: true }),
  });
  await expect(walkedRow).toContainText('Walked');
});

test('mobile layout stays within the viewport on home and walkthrough', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto('/');
  const overflows = async () =>
    page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);

  await expect(page.getByRole('heading', { name: /Learn the lines/i })).toBeVisible();
  expect(await overflows()).toBe(false);

  await page.locator('.opening-card').first().getByRole('button', { name: 'View lines' }).click();
  await expect(page.getByRole('heading', { level: 1, name: 'Italian Game' })).toBeVisible();
  expect(await overflows()).toBe(false);

  await page.getByRole('button', { name: 'Walk all lines' }).click();
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
  expect(await overflows()).toBe(false);
});

test('spaced review unlocks only explored lines, grades, persists, and resets', async ({ page }) => {
  await page.goto('/');
  await expect(page.locator('.stat-number').first()).toHaveText('0');
  await expect(page.getByRole('button', { name: 'Nothing due yet' })).toBeDisabled();

  const opening = catalog.openings.find((candidate) => candidate.id === 'italian-game');
  if (!opening) throw new Error('Missing Italian Game test data');
  const line = opening.lines[0];
  const unlockedCards = catalog.cards
    .filter((candidate) => candidate.lineId === line.id)
    .sort((a, b) => a.id.localeCompare(b.id));
  const card = unlockedCards[0];
  if (!card) throw new Error('Missing unlocked test card');

  // Complete one line; opponent replies advance automatically without a Next move button.
  await page.locator('.opening-card').first().getByRole('button', { name: 'View lines' }).click();
  const row = page.locator('.line-item', {
    has: page.getByRole('heading', { name: line.name, exact: true }),
  });
  await row.getByRole('button', { name: 'Walk this line' }).click();
  await completeLearnerMoves(page, line);
  await expect(page.locator('.line-complete-banner')).toBeVisible();
  await expect(page.locator('.feedback .explanation')).toContainText(
    line.moves.filter((move) => move.side === (line.learnerColor === 'white' ? 'w' : 'b')).slice(-1)[0]!.explanation,
  );

  await page.getByRole('button', { name: 'All openings' }).click();
  await expect(page.locator('.stat-number').first()).toHaveText(String(unlockedCards.length));

  await page.getByRole('button', { name: 'Review due cards' }).click();
  await expect(page.locator('.counter')).toContainText('Card 1');
  await expect(page.locator('.counter')).toContainText(String(Math.min(20, unlockedCards.length)));
  await expect(page.getByRole('heading', { name: 'Find the next move' })).toBeVisible();
  await expect(page.locator('.context-block')).toContainText(card.lineName);

  // The review card links out to the source line walkthrough.
  await page.getByRole('button', { name: 'Explore this line →' }).click();
  await expect(page.getByRole('heading', { level: 1, name: line.name })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Your move' })).toBeVisible();
  await page.getByRole('button', { name: '← Back to Italian Game' }).click();
  await page.getByRole('button', { name: `Review due (${unlockedCards.length})`, exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Find the next move' })).toBeVisible();
  await expect(page.locator('.context-block')).toContainText(card.lineName);

  // Wrong move first, then check the feedback and explanation.
  await playMove(page, card.uci === 'e2e4' ? 'd2d4' : 'e2e4');
  await expect(page.locator('.feedback')).toContainText('Not quite');
  await expect(page.locator('.expected-move')).toContainText(card.san);
  await expect(page.locator('.explanation')).toContainText(card.explanation);
  await expect(page.getByText('How well did you recall it?')).toBeVisible();

  await page.locator('[data-grade="good"]').click();
  await expect(page.locator('.counter')).toContainText('Card 2');

  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem('chess-opening-trainer:v1') ?? '{}'));
  expect(saved.schedules[card.id]).toBeTruthy();
  expect(saved.schedules[card.id].reps).toBe(1);
  expect(saved.schedules[card.id].cardId).toBe(card.id);
  expect(saved.walkthroughs[line.id]).toMatchObject({ completed: true });

  // Reloading starts a fresh home view but retains both the walked line and its schedule.
  await page.reload();
  await expect(page.getByRole('heading', { name: /Learn the lines/i })).toBeVisible();
  await expect(page.locator('.stat-number').first()).toHaveText(String(unlockedCards.length - 1));

  // Reset requires confirmation and clears both schedules and walkthrough data, re-locking every line.
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Reset progress' }).click();
  await expect(page.locator('.notice')).toContainText('reset');
  await expect(page.locator('.stat-number').first()).toHaveText('0');
  const afterReset = await page.evaluate(() => localStorage.getItem('chess-opening-trainer:v1'));
  expect(afterReset).toBeNull();
});
