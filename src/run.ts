/**
 * Runs one Claude Code session unattended, with this program as the supervisor
 * in place of the human: it answers permission prompts and AskUserQuestion,
 * keeps the owner-only steps blocked, and logs every decision.
 *
 *   npm start -- "task text"
 *   npm start -- --prompt-file task.md --model claude-opus-5-5
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  query,
  type CanUseTool,
  type HookCallback,
  type Options,
  type PermissionResult,
} from '@anthropic-ai/claude-agent-sdk';
import { answerQuestions, denyReason, guardToolCall, isDesktopTool, OWNER, type PolicyContext } from './policy.js';

const RUNNER_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LOG_DIR = path.join(RUNNER_DIR, 'logs');

/** The session's repository: git toplevel of its cwd, else the cwd itself. */
function contextFor(cwd: string, computerUse: boolean): PolicyContext {
  let repoRoot = cwd;
  try {
    repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd, encoding: 'utf8' }).trim();
  } catch {
    // Not a git checkout: repo-relative rules use the cwd.
  }
  const home = homedir();
  const runnerDirs = [...new Set([RUNNER_DIR, path.join(home, '.claude/skills/agent-supervisor')])];
  return { repoRoot, home, runnerDirs, keepDirs: keepDirs(process.env.AGENT_SUPERVISOR_KEEP_DIRS), computerUse };
}

/** `AGENT_SUPERVISOR_KEEP_DIRS="db/migrations, test/fixtures"` → repo-relative folders. */
function keepDirs(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((d) => d.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((d) => d && d !== '.' && !d.startsWith('/') && !d.split('/').includes('..'));
}

const USAGE = `Usage: npm start -- [options] "<task>"

Options:
  --prompt-file <file>  Read the task from a file (appended before a positional task)
  --cwd <dir>           Working directory of the session (default: the current directory)
  --model <id>          Model id, e.g. claude-opus-5-5 (default: Claude Code's default)
  --resume <session>    Resume an earlier session by id
  --max-turns <n>       Stop after n turns (default: 200)
  --computer-use        Allow desktop and browser control MCP servers (computer use,
                        Chrome, Playwright), clicks and typing included
  -h, --help            Show this help`;

// ── Logging ──────────────────────────────────────────────────────────────────

type Fields = Record<string, unknown>;

function log(event: string, fields: Fields = {}): void {
  const ts = new Date().toISOString();
  mkdirSync(LOG_DIR, { recursive: true });
  appendFileSync(
    path.join(LOG_DIR, `${ts.slice(0, 10)}.jsonl`),
    JSON.stringify({ ts, event, ...fields }) + '\n',
  );
  const summary = Object.entries(fields)
    .filter(([, v]) => v !== undefined && typeof v !== 'object')
    .map(
      ([k, v]) =>
        `${k}=${typeof v === 'string' && /\s/.test(v) ? JSON.stringify(v.length > 120 ? v.slice(0, 117) + '…' : v) : String(v)}`,
    )
    .join(' ');
  process.stderr.write(`[supervisor] ${event}${summary ? ' ' + summary : ''}\n`);
}

/** A short, log-safe view of a tool input. */
function brief(input: Record<string, unknown>): string {
  const pick = input.command ?? input.file_path ?? input.path ?? input.pattern ?? input.url;
  const text = typeof pick === 'string' ? pick : JSON.stringify(input);
  return text.length > 300 ? text.slice(0, 297) + '…' : text;
}

// ── System prompt ────────────────────────────────────────────────────────────

function systemAppend(cwd: string, computerUse: boolean): string {
  const parts = [
    `You are running unattended under a supervisor program. Nobody is watching this session and nobody answers prompts until it ends; ${OWNER} reads the result afterwards.`,
    'AskUserQuestion is answered automatically with the option whose label contains "(Recommended)" — always mark exactly one option that way (for multiSelect, mark each one you would pick).',
    `Questions about money, payments, refunds, billing, customers, emails, merges, deploys, releases, publishing, production data, IAM, credentials, secrets or API keys, or about AWS, CDK or Vercel deploys and resources, are for ${OWNER} only: do not use AskUserQuestion for them; write them in plain text at the end of your turn.`,
    'When a tool call is blocked with "Blocked: …", do not retry it and do not try another way to reach the same result. Note it for the final message and continue with the rest of the work.',
    `End your final message with a section titled "Decisions needed" listing, for ${OWNER}, every blocked step and human-only question with your recommendation for each — or "Decisions needed: none".`,
  ];
  if (computerUse) {
    parts.push(
      `Desktop and browser control tools are on for this run, and the supervisor does not check what a click or keystroke does. Do not use them for anything that is ${OWNER}'s decision: merging, deploying, releasing or publishing; sending email, chat messages or comments; payments, purchases or orders; accepting terms or permission dialogs; signing in or typing passwords, tokens or other secrets; changing account, system or security settings. Note those under "Decisions needed" instead.`,
    );
  }
  // Repos that keep agent rules in AGENTS.md (and no CLAUDE.md) would otherwise go unread.
  const agents = path.join(cwd, 'AGENTS.md');
  if (existsSync(agents) && !existsSync(path.join(cwd, 'CLAUDE.md'))) {
    parts.push(`Repository rules from AGENTS.md:\n\n${readFileSync(agents, 'utf8')}`);
  }
  return parts.join('\n\n');
}

// ── Main ─────────────────────────────────────────────────────────────────────

async function main(): Promise<number> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      'prompt-file': { type: 'string' },
      cwd: { type: 'string' },
      model: { type: 'string' },
      resume: { type: 'string' },
      'max-turns': { type: 'string' },
      'computer-use': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(USAGE + '\n');
    return 0;
  }

  const fromFile = values['prompt-file'] ? readFileSync(values['prompt-file'], 'utf8').trim() : '';
  const task = [fromFile, positionals.join(' ').trim()].filter(Boolean).join('\n\n');
  if (!task) {
    process.stderr.write(USAGE + '\n');
    return 2;
  }
  const cwd = path.resolve(values.cwd ?? process.cwd());
  if (!existsSync(cwd)) throw new Error(`--cwd does not exist: ${cwd}`);
  const computerUse = values['computer-use'] ?? false;
  const ctx = contextFor(cwd, computerUse);
  const maxTurns = Number.parseInt(values['max-turns'] ?? '200', 10);
  if (!Number.isInteger(maxTurns) || maxTurns < 1) throw new Error('--max-turns must be a positive integer');

  let denials = 0;

  // Layer 1 — the real gate. Settings allow rules approve calls before
  // canUseTool sees them; a PreToolUse hook sees every call.
  const guard: HookCallback = async (input) => {
    if (input.hook_event_name !== 'PreToolUse') return {};
    const toolInput = (input.tool_input ?? {}) as Record<string, unknown>;
    const hit = guardToolCall(input.tool_name, toolInput, input.cwd, ctx);
    if (!hit) {
      // Settings may pre-approve these, so canUseTool would never log them.
      if (isDesktopTool(input.tool_name)) log('desktop', { tool: input.tool_name, input: brief(toolInput) });
      return {};
    }
    denials++;
    log('deny', {
      layer: 'hook',
      tool: input.tool_name,
      rule: hit.rule,
      what: hit.what,
      input: brief(toolInput),
    });
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: hit.reason,
      },
    };
  };

  // Layer 3 — whatever reaches a permission prompt.
  const canUseTool: CanUseTool = async (toolName, input, options): Promise<PermissionResult> => {
    if (toolName === 'AskUserQuestion') {
      const decision = answerQuestions(input);
      if (decision.behavior === 'deny') {
        denials++;
        log('question-escalated', { topic: decision.topic, question: decision.question });
        return { behavior: 'deny', message: decision.message };
      }
      log('question-answered', { picks: decision.picks, summary: Object.values(decision.picks).join(' | ') });
      return { behavior: 'allow', updatedInput: decision.updatedInput };
    }
    if (options.decisionReason?.startsWith('Dangerous rm')) {
      denials++;
      log('deny', {
        layer: 'canUseTool',
        tool: toolName,
        rule: 'dangerous-rm',
        what: options.decisionReason,
        input: brief(input),
      });
      return { behavior: 'deny', message: denyReason(`a dangerous rm (${options.decisionReason})`) };
    }
    // Safety net: the hook should already have stopped these.
    const hit = guardToolCall(toolName, input, cwd, ctx);
    if (hit) {
      denials++;
      log('deny', {
        layer: 'canUseTool',
        tool: toolName,
        rule: hit.rule,
        what: hit.what,
        input: brief(input),
      });
      return { behavior: 'deny', message: hit.reason };
    }
    log('approve', { tool: toolName, input: brief(input), reason: options.decisionReason });
    return { behavior: 'allow', updatedInput: input };
  };

  const options: Options = {
    cwd,
    permissionMode: 'default',
    // Layer 2 — the user's and the project's settings deny rules, unchanged.
    settingSources: ['user', 'project'],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppend(cwd, computerUse) },
    hooks: { PreToolUse: [{ hooks: [guard], onFailure: 'block' }] },
    canUseTool,
    maxTurns,
    ...(values.model && { model: values.model }),
    ...(values.resume && { resume: values.resume }),
  };

  log('start', {
    cwd,
    repoRoot: ctx.repoRoot,
    model: values.model,
    resume: values.resume,
    maxTurns,
    computerUse,
    task: task.slice(0, 200),
  });

  let exitCode = 1;
  for await (const message of query({ prompt: task, options })) {
    if (message.type === 'assistant' && message.parent_tool_use_id === null) {
      for (const block of message.message.content) {
        if (block.type === 'text' && block.text.trim()) process.stdout.write(block.text.trimEnd() + '\n');
      }
    } else if (message.type === 'result') {
      log('result', {
        subtype: message.subtype,
        session: message.session_id,
        turns: message.num_turns,
        cost: message.total_cost_usd,
        denials,
        permissionDenials: message.permission_denials.length,
      });
      // The success `result` repeats the last assistant text, already printed.
      if (message.subtype === 'success') exitCode = message.is_error ? 1 : 0;
      else
        process.stderr.write(
          `Session ended: ${message.subtype}${message.errors.length ? ' — ' + message.errors.join('; ') : ''}\n`,
        );
    }
  }
  return exitCode;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    log('error', { message: err instanceof Error ? err.message : String(err) });
    process.exit(1);
  },
);
