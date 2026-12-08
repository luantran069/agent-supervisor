/**
 * Starts the runner detached and waits for it in steps, so a caller whose
 * commands are capped at ten minutes (a skill's subagent) can stay with a run
 * of any length using plain foreground commands.
 *
 *   npm run --silent bg -- start [run options] "task"   → prints the run id
 *   npm run --silent bg -- wait <run id> [--seconds n]  → waits up to n seconds (default 540)
 *
 * Each run keeps `logs/runs/<id>.out` (stdout and stderr) and, once it has
 * exited, `logs/runs/<id>.exit` (the exit code); `<id>.pid` is the wrapper's pid.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNS_DIR = path.join(RUNNER_DIR, 'logs', 'runs');
const TSX = path.join(RUNNER_DIR, 'node_modules', '.bin', 'tsx');

const USAGE = `Usage:
  npm run --silent bg -- start [run options] "<task>"   Start a run detached; prints its id
  npm run --silent bg -- wait <id> [--seconds <n>]      Wait up to n seconds (default 540)`;

function start(args: string[]): number {
  mkdirSync(RUNS_DIR, { recursive: true });
  const id = `${new Date().toISOString().replace(/[-:]/g, '').replace(/\..*/, '')}-${process.pid}`;
  const base = path.join(RUNS_DIR, id);
  // sh writes the exit file after the run ends; detached, it outlives this process.
  const child = spawn(
    'sh',
    ['-c', '"$TSX" src/run.ts "$@" > "$BASE.out" 2>&1; echo $? > "$BASE.exit"', 'sh', ...args],
    { cwd: RUNNER_DIR, detached: true, stdio: 'ignore', env: { ...process.env, TSX, BASE: base } },
  );
  child.unref();
  writeFileSync(`${base}.pid`, String(child.pid));
  process.stdout.write(`run ${id} started\n`);
  return 0;
}

function alive(base: string): boolean {
  try {
    process.kill(Number(readFileSync(`${base}.pid`, 'utf8')), 0);
    return true;
  } catch (err) {
    // EPERM: the process exists but belongs to someone else.
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function tail(text: string, lines: number): string {
  const all = text.trimEnd().split('\n');
  return (all.length > lines ? ['…', ...all.slice(-lines)] : all).join('\n');
}

async function wait(id: string | undefined, seconds: number): Promise<number> {
  if (!id || !/^[\w-]+$/.test(id)) {
    process.stderr.write(USAGE + '\n');
    return 2;
  }
  const base = path.join(RUNS_DIR, id);
  if (!existsSync(`${base}.out`) && !existsSync(`${base}.exit`)) {
    process.stderr.write(`No run ${id} in ${RUNS_DIR}\n`);
    return 2;
  }
  const deadline = Date.now() + seconds * 1000;
  while (!existsSync(`${base}.exit`) && alive(base) && Date.now() < deadline) await sleep(2000);
  const out = existsSync(`${base}.out`) ? readFileSync(`${base}.out`, 'utf8') : '';
  if (!existsSync(`${base}.exit`) && !alive(base)) {
    process.stdout.write(`run ${id} stopped without an exit code (killed?)\n--- output ---\n${tail(out, 400)}\n`);
    return 1;
  }
  if (!existsSync(`${base}.exit`)) {
    process.stdout.write(`run ${id} still running; wait again\n--- last lines ---\n${tail(out, 15)}\n`);
    return 0;
  }
  const code = readFileSync(`${base}.exit`, 'utf8').trim();
  process.stdout.write(`run ${id} exited with code ${code}\n--- output ---\n${tail(out, 400)}\n`);
  return 0;
}

const [command, ...rest] = process.argv.slice(2);
let code = 2;
if (command === 'start' && rest.length) code = start(rest);
else if (command === 'wait') {
  const i = rest.indexOf('--seconds');
  const seconds = i >= 0 ? Number(rest[i + 1]) : 540;
  const id = rest.filter((_, j) => i < 0 || (j !== i && j !== i + 1))[0];
  code = Number.isFinite(seconds) && seconds > 0 ? await wait(id, seconds) : 2;
} else process.stderr.write(USAGE + '\n');
process.exit(code);
