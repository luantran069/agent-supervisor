/**
 * What a supervised session is told, and the settings both modes share: the
 * SDK runner (`run.ts`) appends it to the system prompt, the app hook
 * (`app-hook.ts`) adds it as context to the session's first prompt.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

/** `AGENT_SUPERVISOR_KEEP_DIRS="db/migrations, test/fixtures"` → repo-relative folders. */
export function keepDirs(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((d) => d.trim().replace(/^\.\//, '').replace(/\/+$/, ''))
    .filter((d) => d && d !== '.' && !d.startsWith('/') && !d.split('/').includes('..'));
}

export function systemAppend(cwd: string, computerUse: boolean, owner: string): string {
  const parts = [
    `You are running unattended under a supervisor program. Nobody is watching this session and nobody answers prompts until it ends; ${owner} reads the result afterwards.`,
    'AskUserQuestion is answered automatically with the option whose label contains "(Recommended)" — always mark exactly one option that way (for multiSelect, mark each one you would pick).',
    `Questions about money, payments, refunds, billing, customers, emails, merges, deploys, releases, publishing, production data, IAM, credentials, secrets or API keys, or about AWS, CDK or Vercel deploys and resources, are for ${owner} only: do not use AskUserQuestion for them; write them in plain text at the end of your turn.`,
    'When a tool call is blocked with "Blocked: …", do not retry it and do not try another way to reach the same result. Note it for the final message and continue with the rest of the work.',
    `End your final message with a section titled "Decisions needed" listing, for ${owner}, every blocked step and human-only question with your recommendation for each — or "Decisions needed: none".`,
  ];
  if (computerUse) {
    parts.push(
      `Desktop and browser control tools are on for this run, and the supervisor does not check what a click or keystroke does. Do not use them for anything that is ${owner}'s decision: merging, deploying, releasing or publishing; sending email, chat messages or comments; payments, purchases or orders; accepting terms or permission dialogs; signing in or typing passwords, tokens or other secrets; changing account, system or security settings. Note those under "Decisions needed" instead.`,
    );
  }
  // Repos that keep agent rules in AGENTS.md (and no CLAUDE.md) would otherwise go unread.
  const agents = path.join(cwd, 'AGENTS.md');
  if (existsSync(agents) && !existsSync(path.join(cwd, 'CLAUDE.md'))) {
    parts.push(`Repository rules from AGENTS.md:\n\n${readFileSync(agents, 'utf8')}`);
  }
  return parts.join('\n\n');
}
