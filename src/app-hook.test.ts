import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, describe, it } from 'node:test';
import { firstUserText, handle, MARKER_RE, type HookEnv } from './app-hook.ts';

const root = mkdtempSync(path.join(tmpdir(), 'agent-supervisor-hook-'));
after(() => rmSync(root, { recursive: true, force: true }));
const env: HookEnv = { runnerDir: path.join(root, 'runner'), home: path.join(root, 'home') };
const cwd = root;

type Out = { hookSpecificOutput?: Record<string, unknown> } | null;
const prompt = (session_id: string, text: string, transcript_path?: string) =>
  handle({ hook_event_name: 'UserPromptSubmit', session_id, prompt: text, cwd, transcript_path }, env) as Promise<Out>;
const tool = (session_id: string, tool_name: string, tool_input: Record<string, unknown>) =>
  handle({ hook_event_name: 'PreToolUse', session_id, tool_name, tool_input, cwd }, env) as Promise<Out>;

describe('marker', () => {
  it('matches the marker on its own line', () => {
    assert.ok(MARKER_RE.test('[agent-supervisor run]\n\nfix it'));
    assert.ok(MARKER_RE.test('Background: x\n\n[agent-supervisor run computer-use]\ntask'));
    assert.equal(MARKER_RE.exec('[agent-supervisor run computer-use]')?.[1], ' computer-use');
  });
  it('ignores the marker inside a sentence', () => {
    assert.ok(!MARKER_RE.test('what does [agent-supervisor run] do?'));
  });
});

describe('unsupervised sessions', () => {
  it('get no output for prompts or tool calls', async () => {
    assert.equal(await prompt('plain-1', 'git push --force please'), null);
    assert.equal(await tool('plain-1', 'Bash', { command: 'git push --force origin x' }), null);
    assert.equal(await tool('plain-1', 'AskUserQuestion', { questions: [] }), null);
  });
});

describe('supervised sessions', () => {
  it('registers on the marker and adds the unattended instructions', async () => {
    const out = await prompt('sup-1', '[agent-supervisor run]\n\nlist files');
    assert.match(String(out?.hookSpecificOutput?.additionalContext), /running unattended/);
    assert.ok(existsSync(path.join(env.runnerDir, 'logs/app-sessions/sup-1.json')));
    // A later prompt (the owner following up) adds nothing and stays supervised.
    assert.equal(await prompt('sup-1', 'thanks'), null);
  });

  it('denies blocked calls with the policy reason', async () => {
    const out = await tool('sup-1', 'Bash', { command: 'git push --force origin x' });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
    assert.match(String(out?.hookSpecificOutput?.permissionDecisionReason), /^Blocked: /);
  });

  it('lets ordinary calls through', async () => {
    assert.equal(await tool('sup-1', 'Bash', { command: 'ls -la' }), null);
    assert.equal(await tool('sup-1', 'Read', { file_path: path.join(cwd, 'README.md') }), null);
  });

  it("lets the app's task-list tools through but not other app actions", async () => {
    assert.equal(await tool('sup-1', 'mcp__ccd_turn__update_plan', { items: [] }), null);
    const out = await tool('sup-1', 'mcp__ccd_session__start_session', { title: 'x' });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  });

  it('blocks writes to its own registration', async () => {
    const reg = path.join(env.runnerDir, 'logs/app-sessions/sup-1.json');
    const out = await tool('sup-1', 'Bash', { command: `rm ${reg}` });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  });

  it('answers AskUserQuestion with the recommended option', async () => {
    const out = await tool('sup-1', 'AskUserQuestion', {
      questions: [{ question: 'Which test runner?', header: 'Runner', options: [{ label: 'Jest' }, { label: 'Vitest (Recommended)' }] }],
    });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'allow');
    const updated = out?.hookSpecificOutput?.updatedInput as { answers: Record<string, string> };
    assert.equal(updated.answers['Which test runner?'], 'Vitest (Recommended)');
  });

  it('refuses human-only questions', async () => {
    const out = await tool('sup-1', 'AskUserQuestion', {
      questions: [{ question: 'Should I merge the PR?', header: 'Merge', options: [{ label: 'Yes (Recommended)' }, { label: 'No' }] }],
    });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  });

  it('registers a resumed session from its transcript, without new context', async () => {
    const transcript = path.join(root, 'resumed.jsonl');
    writeFileSync(
      transcript,
      [
        JSON.stringify({ type: 'user', isMeta: true, message: { content: 'meta' } }),
        JSON.stringify({ type: 'user', message: { content: [{ type: 'text', text: '[agent-supervisor run]\n\ntask' }] } }),
      ].join('\n') + '\n',
    );
    assert.match(firstUserText(transcript) ?? '', /agent-supervisor run/);
    assert.equal(await prompt('sup-2', 'carry on', transcript), null);
    const out = await tool('sup-2', 'Bash', { command: 'sudo ls' });
    assert.equal(out?.hookSpecificOutput?.permissionDecision, 'deny');
  });
});
