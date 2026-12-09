/**
 * The supervisor for sessions the Claude desktop app starts, so a supervised
 * run shows in the app's sidebar like any other session.
 *
 * Registered in `~/.claude/settings.json` for UserPromptSubmit and PreToolUse
 * and run by Node directly (it strips the types; no tsx, no build):
 *
 *   node ~/.claude/skills/agent-supervisor/src/app-hook.ts
 *
 * - UserPromptSubmit: a prompt with the marker line `[agent-supervisor run]`
 *   (or `[agent-supervisor run computer-use]`) registers the session and adds
 *   the unattended-run instructions as context.
 * - PreToolUse: for registered sessions only, applies the same policy as the
 *   SDK runner (`guardToolCall`) and answers AskUserQuestion. Every other
 *   session exits at once with no output.
 *
 * Registrations live in `logs/app-sessions/<session id>.json`, inside the
 * runner folder, which the policy already protects, so a session cannot
 * remove its own registration.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MARKER_RE = /^\[agent-supervisor run( computer-use)?\][ \t]*$/m;

export interface HookInput {
  hook_event_name?: string;
  session_id?: string;
  transcript_path?: string;
  cwd?: string;
  prompt?: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

export interface HookEnv {
  /** The runner folder; registrations and logs go under its `logs/`. */
  runnerDir: string;
  home: string;
  /** `AGENT_SUPERVISOR_KEEP_DIRS`. */
  keepDirsEnv?: string;
}

interface Registration {
  cwd: string;
  repoRoot: string;
  computerUse: boolean;
  startedAt: string;
}

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function regPath(env: HookEnv, sessionId: string): string | null {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) return null;
  return path.join(env.runnerDir, 'logs', 'app-sessions', `${sessionId}.json`);
}

function readRegistration(env: HookEnv, sessionId: string | undefined): Registration | null {
  const file = sessionId ? regPath(env, sessionId) : null;
  if (!file || !existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as Registration;
}

function log(env: HookEnv, event: string, fields: Record<string, unknown>): void {
  const ts = new Date().toISOString();
  const dir = path.join(env.runnerDir, 'logs');
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, `${ts.slice(0, 10)}.jsonl`), JSON.stringify({ ts, event, mode: 'app', ...fields }) + '\n');
}

function brief(input: Record<string, unknown>): string {
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url;
  const text = typeof pick === 'string' ? pick : JSON.stringify(input);
  return text.length > 300 ? text.slice(0, 297) + '…' : text;
}

function repoRootOf(cwd: string): string {
  try {
    return execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    return cwd;
  }
}

/** The text of the first real user message in a transcript, read from its first 256 KB. */
export function firstUserText(transcriptPath: string): string | null {
  if (!existsSync(transcriptPath)) return null;
  const fd = openSync(transcriptPath, 'r');
  const buf = Buffer.alloc(256 * 1024);
  const n = readSync(fd, buf, 0, buf.length, 0);
  closeSync(fd);
  for (const line of buf.subarray(0, n).toString('utf8').split('\n')) {
    let entry: { type?: string; isMeta?: boolean; message?: { content?: unknown } };
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry.type !== 'user' || entry.isMeta) continue;
    const content = entry.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const texts = content
        .filter((b): b is { type: string; text: string } => b?.type === 'text' && typeof b.text === 'string')
        .map((b) => b.text);
      if (texts.length) return texts.join('\n');
    }
  }
  return null;
}

async function onPrompt(input: HookInput, env: HookEnv): Promise<object | null> {
  const sessionId = input.session_id ?? '';
  const file = regPath(env, sessionId);
  if (!file) return null;
  if (existsSync(file)) return null; // already supervised; a follow-up from the owner

  let match = MARKER_RE.exec(input.prompt ?? '');
  const resumed = !match;
  // A resumed run can get a new session id: its transcript still starts with the marker.
  if (!match && input.transcript_path) match = MARKER_RE.exec(firstUserText(input.transcript_path) ?? '');
  if (!match) return null;

  const cwd = input.cwd ?? process.cwd();
  const reg: Registration = {
    cwd,
    repoRoot: repoRootOf(cwd),
    computerUse: Boolean(match[1]),
    startedAt: new Date().toISOString(),
  };
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(reg, null, 2) + '\n');
  log(env, 'start', { session: sessionId, cwd, repoRoot: reg.repoRoot, computerUse: reg.computerUse, resumed, task: (input.prompt ?? '').slice(0, 200) });
  if (resumed) return null;

  const { OWNER } = await import('./policy.ts');
  const { systemAppend } = await import('./instructions.ts');
  return {
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: systemAppend(cwd, reg.computerUse, OWNER),
    },
  };
}

async function onToolUse(input: HookInput, env: HookEnv): Promise<object | null> {
  const reg = readRegistration(env, input.session_id);
  if (!reg) return null;

  const { answerQuestions, guardToolCall, isDesktopTool } = await import('./policy.ts');
  const { keepDirs } = await import('./instructions.ts');
  const tool = input.tool_name ?? '';
  const toolInput = input.tool_input ?? {};
  const session = input.session_id;
  const deny = (reason: string) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
  });

  if (tool === 'AskUserQuestion') {
    const decision = answerQuestions(toolInput);
    if (decision.behavior === 'deny') {
      log(env, 'question-escalated', { session, topic: decision.topic, question: decision.question });
      return deny(decision.message);
    }
    log(env, 'question-answered', { session, picks: decision.picks, summary: Object.values(decision.picks).join(' | ') });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'allow',
        permissionDecisionReason: 'Answered by agent-supervisor',
        updatedInput: decision.updatedInput,
      },
    };
  }

  const ctx = {
    repoRoot: reg.repoRoot,
    home: env.home,
    runnerDirs: [...new Set([env.runnerDir, path.join(env.home, '.claude/skills/agent-supervisor')])],
    keepDirs: keepDirs(env.keepDirsEnv),
    computerUse: reg.computerUse,
  };
  // The app's own task list and next-step box only change what the app shows.
  if (tool.startsWith('mcp__ccd_turn__')) return null;
  const hit = guardToolCall(tool, toolInput, input.cwd ?? reg.cwd, ctx);
  if (hit) {
    log(env, 'deny', { session, layer: 'app-hook', tool, rule: hit.rule, what: hit.what, input: brief(toolInput) });
    return deny(hit.reason);
  }
  if (isDesktopTool(tool)) log(env, 'desktop', { session, tool, input: brief(toolInput) });
  return null;
}

export async function handle(input: HookInput, env: HookEnv): Promise<object | null> {
  if (input.hook_event_name === 'UserPromptSubmit') return onPrompt(input, env);
  if (input.hook_event_name === 'PreToolUse') return onToolUse(input, env);
  return null;
}

async function main(): Promise<void> {
  const env: HookEnv = { runnerDir: RUNNER_DIR, home: homedir(), keepDirsEnv: process.env.AGENT_SUPERVISOR_KEEP_DIRS };
  let input: HookInput = {};
  try {
    input = JSON.parse(readFileSync(0, 'utf8')) as HookInput;
    const out = await handle(input, env);
    if (out) process.stdout.write(JSON.stringify(out) + '\n');
  } catch (err) {
    // Fail closed for supervised sessions only; never get in the way of other sessions.
    let supervised = false;
    try {
      supervised = readRegistration(env, input.session_id) !== null;
    } catch {
      supervised = true;
    }
    if (supervised && input.hook_event_name === 'PreToolUse') {
      const message = err instanceof Error ? err.message : String(err);
      process.stdout.write(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'PreToolUse',
            permissionDecision: 'deny',
            permissionDecisionReason: `Blocked: the agent-supervisor hook failed (${message}). Note it under "Decisions needed" and continue without this step.`,
          },
        }) + '\n',
      );
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
