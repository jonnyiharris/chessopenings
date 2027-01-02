#!/usr/bin/env node
/**
 * Turn freshly submitted mistakes into updated notes and a rebuilt site.
 *
 * Called by server.py in the background right after a submission is stored, so
 * the learner never has to run anything themselves.
 *
 *   node scripts/process-submissions.mjs
 *
 * Steps: enrich every submission under data/mistakes -> rebuild dist/.
 * A lock file means overlapping submissions coalesce instead of running the
 * engine twice; a stale lock (a crashed run) is ignored after LOCK_TTL.
 *
 * The result is written to data/mistakes/last-run.json, which the app polls.
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const STORE = path.join(ROOT, 'data', 'mistakes');
const LOCK = path.join(STORE, '.processing');
const STATUS = path.join(STORE, 'last-run.json');
const EXPLANATIONS = path.join(ROOT, 'data', 'mistake-explanations.json');
const LOCK_TTL_MS = 10 * 60 * 1000;

/**
 * Read `.env.local` so the rebuild sees the same upload token as a manual build.
 * vite loads this file itself, but the worker may run from a context where the
 * variable is not exported, which would silently ship a bundle with no token.
 */
async function loadEnvLocal() {
  try {
    const text = await fs.readFile(path.join(ROOT, '.env.local'), 'utf8');
    for (const line of text.split('\n')) {
      const match = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
      if (!match) continue;
      const [, key, raw] = match;
      if (process.env[key] === undefined) {
        process.env[key] = raw.replace(/^["']|["']$/g, '');
      }
    }
  } catch {
    // No .env.local: the build simply has no upload token.
  }
}

function run(command, args, label) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let output = '';
    const collect = (chunk) => {
      output += chunk.toString();
      // Keep the captured log bounded.
      if (output.length > 20000) output = output.slice(-20000);
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => resolve({ ok: false, output: `${label}: ${error.message}` }));
    child.on('close', (code) => resolve({ ok: code === 0, output: output.trim() }));
  });
}

async function readStatus() {
  try {
    return JSON.parse(await fs.readFile(STATUS, 'utf8'));
  } catch {
    return null;
  }
}

async function writeStatus(patch) {
  await fs.mkdir(STORE, { recursive: true });
  const previous = (await readStatus()) ?? {};
  await fs.writeFile(STATUS, `${JSON.stringify({ ...previous, ...patch }, null, 2)}\n`, 'utf8');
}

/** How many explanations the notes file holds, used to report what changed. */
async function explanationCount() {
  try {
    const parsed = JSON.parse(await fs.readFile(EXPLANATIONS, 'utf8'));
    return Array.isArray(parsed.explanations) ? parsed.explanations.length : 0;
  } catch {
    return 0;
  }
}

async function acquireLock() {
  await fs.mkdir(STORE, { recursive: true });
  try {
    const stat = await fs.stat(LOCK);
    if (Date.now() - stat.mtimeMs < LOCK_TTL_MS) return false; // a live run
    await fs.rm(LOCK, { force: true }); // stale from a crash
  } catch {
    // No lock: fine, take it.
  }
  await fs.writeFile(LOCK, String(process.pid), 'utf8');
  return true;
}

async function main() {
  await loadEnvLocal();
  if (!(await acquireLock())) {
    console.log('Another run is already processing submissions; nothing to do.');
    return;
  }

  const startedAt = new Date().toISOString();
  const before = await explanationCount();
  await writeStatus({ state: 'running', startedAt, error: null });

  try {
    const enrich = await run(process.execPath, ['scripts/enrich-mistakes.mjs', STORE, '--llm'], 'enrich');
    const after = await explanationCount();
    const added = Math.max(0, after - before);

    // Only rebuild when the notes actually changed; a no-op submission should
    // not churn the build output.
    let build = { ok: true, output: 'skipped (no new notes)' };
    if (enrich.ok && added > 0) {
      build = await run('npm', ['run', 'build'], 'build');
    }

    const state = enrich.ok && build.ok ? 'done' : 'failed';
    await writeStatus({
      state,
      finishedAt: new Date().toISOString(),
      added,
      totalExplanations: after,
      enrichOk: enrich.ok,
      buildOk: build.ok,
      error: enrich.ok ? (build.ok ? null : build.output.slice(-800)) : enrich.output.slice(-800),
      log: `${enrich.output}\n---\n${build.output}`.slice(-2000),
    });
    console.log(`Submissions processed: ${added} new note(s), build ${build.ok ? 'ok' : 'FAILED'}.`);
  } catch (error) {
    await writeStatus({
      state: 'failed',
      finishedAt: new Date().toISOString(),
      error: error.message,
    });
    throw error;
  } finally {
    await fs.rm(LOCK, { force: true });
  }
}

main().catch((error) => {
  console.error(`process-submissions failed: ${error.message}`);
  process.exitCode = 1;
});
