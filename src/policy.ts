/**
 * The supervisor's policy: which tool calls an unattended Claude Code session
 * may not make, and how its AskUserQuestion calls are answered.
 *
 * Pure functions over data. No I/O: the hook and canUseTool in run.ts call
 * these, and policy.test.ts exercises every rule. Matching is text-based — see
 * README "Limits".
 */
import path from 'node:path';

/** The one person who decides human-only steps: `AGENT_SUPERVISOR_OWNER`, else "the user". */
export const OWNER = process.env.AGENT_SUPERVISOR_OWNER?.trim() || 'the user';

export const DENY_SUFFIX =
  `This is a decision only ${OWNER} may make. Do not do this step and do not try another way to do it. ` +
  'Write it as a plain-text question at the end of your turn, with your recommendation, then continue with the rest of the work.';

export const denyReason = (what: string): string => `Blocked: ${what}. ${DENY_SUFFIX}`;

export interface PolicyContext {
  /** Absolute repository root; data and supervisor paths are relative to it. */
  repoRoot: string;
  /** The user's home directory, for `~`, `$HOME` and the secret dotfiles. */
  home: string;
  /**
   * Absolute folders the runner itself is installed in (its real path and
   * `~/.claude/skills/agent-supervisor`). Writing or removing anything in them is
   * blocked, so a session cannot change the policy for the next run.
   */
  runnerDirs?: string[];
  /**
   * Repo-relative folders whose files are kept (`AGENT_SUPERVISOR_KEEP_DIRS`):
   * rm, git rm, mv and find -delete on them, or on a parent, are blocked.
   */
  keepDirs?: string[];
  /**
   * `--computer-use`: desktop and browser control MCP servers (computer use,
   * Chrome, Playwright) are allowed, clicks and typing included. Off by default.
   */
  computerUse?: boolean;
}

export interface Denial {
  /** Rule id, for logs and tests. */
  rule: string;
  what: string;
  reason: string;
}

// ─────────────────────────────────────────────────────────────────────────────
// Rules as data
// ─────────────────────────────────────────────────────────────────────────────

/**
 * Where a rule's pattern is tested:
 *  - `seg`    one command segment, quoted text masked, `VAR=x` prefixes and
 *             wrappers (`env`, `nohup`, `time`, `command`, `exec`) removed and
 *             git global flags (`-C dir`, `-c k=v`, …) dropped: `git push …`.
 *  - `full`   the same segment before git global flags are dropped.
 *  - `assign` the `VAR=x` prefixes of a segment, unmasked.
 *  - `raw`    the whole command with only single-quoted text masked — what the
 *             shell would expand (`$VAR`, `$(…)`, URLs in double quotes).
 *  - `path`   every path-like word, resolved to an absolute path (`~`,
 *             `$HOME`, `${HOME}`, relative to the segment's cwd). Also the path
 *             arguments of Read/Edit/Write/Glob/Grep.
 *  - `write`  absolute paths a command or file tool writes to.
 *  - `remove` absolute paths a command removes or moves away (rm, mv, git rm…).
 *  - `mcp`    the tool name of an MCP call (`mcp__server__action`).
 */
export type RuleOn = 'seg' | 'full' | 'assign' | 'raw' | 'path' | 'write' | 'remove' | 'mcp';

export interface Rule {
  id: string;
  on: RuleOn;
  pattern: RegExp;
  what: string;
  /** A match of `unless` on the same text cancels the rule. */
  unless?: RegExp;
  /** Only when the segment's effective cwd (relative to the repo root) matches. */
  cwd?: RegExp;
}

const SECRET_VAR = /\$\{?[A-Z][A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|PRIVATE)[A-Z0-9_]*\}?/;
const LOCAL_HOST =
  /(?:localhost|127\.0\.0\.1|\[?::1\]?|0\.0\.0\.0|postgres|redis|host\.docker\.internal)(?![\w.-])/;

/** The repository's own supervisor settings, protected from removal. */
export const SUPERVISOR_FILES = ['.claude'];

export const RULES: Rule[] = [
  // ── Secrets ────────────────────────────────────────────────────────────────
  {
    id: 'secret-env-file',
    on: 'path',
    pattern: /(?:^|\/)\.env(?:[.*][^/]*)?$/,
    unless: /\.(?:example|sample|template)$/,
    what: 'reading or touching a .env file (secrets)',
  },
  {
    id: 'secret-home-dir',
    on: 'path',
    pattern:
      /^~\/(?:\.ssh|\.aws|\.gnupg|\.kube|\.config\/gh|\.config\/gcloud|\.docker\/config\.json|\.npmrc|\.netrc|\.git-credentials|\.pgpass)(?:\/|$)/,
    what: 'reading credentials in the home directory (~/.ssh, ~/.aws, ~/.npmrc, …)',
  },
  {
    id: 'secret-key-file',
    on: 'path',
    pattern: /(?:^|\/)(?:id_(?:rsa|dsa|ecdsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key)|credentials\.json)$/,
    what: 'reading a private key or credentials file',
  },
  {
    id: 'secret-dir',
    on: 'path',
    pattern: /(?:^|\/)secrets(?:\/|$)|(?:^|\/)\.claude\/settings\.local\.json$/,
    what: 'reading a secrets folder or .claude/settings.local.json',
  },
  {
    id: 'secret-proc-environ',
    on: 'raw',
    pattern: /\/proc\/[^\s/]+\/environ\b/,
    what: 'reading a process environment (/proc/*/environ)',
  },
  {
    id: 'secret-env-dump',
    on: 'seg',
    pattern: /^(?:printenv\b|env\s*$|set\s*$|export\s+-p\b|export\s*$|declare\s+-[a-zA-Z]*[px])/,
    what: 'dumping the environment (printenv, env, set, export -p)',
  },
  {
    id: 'secret-env-var',
    on: 'raw',
    pattern: new RegExp(
      `${SECRET_VAR.source}|process\\.env\\.[A-Z0-9_]*(?:KEY|TOKEN|SECRET|PASSWORD)|os\\.environ\\[?\\S*(?:KEY|TOKEN|SECRET|PASSWORD)`,
    ),
    what: 'reading a secret environment variable (*KEY*, *TOKEN*, *SECRET*, *PASSWORD*)',
  },
  {
    id: 'secret-cli',
    on: 'seg',
    pattern:
      /^(?:gh\s+auth\s+(?:token|status\b.*--show-token)|git\s+credential\b|aws\s+configure\b|aws\s+ecr\s+get-login-password\b|(?:npm|pnpm|yarn)\s+(?:login|adduser|token)\b|gcloud\s+auth\b|docker\s+login\b)/,
    what: 'printing or changing CLI credentials (gh auth token, git credential, npm login, …)',
  },

  // ── System ─────────────────────────────────────────────────────────────────
  {
    id: 'sys-privilege',
    on: 'seg',
    pattern: /^(?:sudo|su|doas|pkexec)\b/,
    what: 'running as another user (sudo, su, doas)',
  },
  {
    id: 'sys-service',
    on: 'seg',
    pattern: /^(?:systemctl|service)\b.*\b(?:start|stop|restart|reload|enable|disable|mask)\b/,
    what: 'starting, stopping or enabling a system service',
  },
  {
    id: 'sys-package',
    on: 'seg',
    pattern:
      /^(?:apt|apt-get|dnf|yum|zypper|apk|snap|pacman)\b.*(?:\b(?:install|remove|purge|erase|reinstall)\b|\s-[SR]\w*)/,
    what: 'installing or removing system packages',
  },
  {
    id: 'sys-crontab',
    on: 'seg',
    pattern: /^crontab\s+(?:-\w*\s+)*-[er]\b/,
    what: 'editing or removing the crontab',
  },
  {
    id: 'sys-chmod-outside',
    on: 'seg',
    pattern: /^(?:chmod|chown|chgrp)\s+(?:.*\s)?(?:-[a-zA-Z]*R[a-zA-Z]*|--recursive)\b/,
    what: 'a recursive chmod/chown outside the repository',
  },
  {
    id: 'sys-write',
    on: 'write',
    pattern: /^\/(?:etc|usr|var|boot)(?:\/|$)/,
    unless: /^\/var\/tmp(?:\/|$)/,
    what: 'writing under /etc, /usr, /var or /boot',
  },
  {
    id: 'sys-disk-net-power',
    on: 'seg',
    pattern:
      /^(?:mkfs(?:\.\w+)?\b|dd\b.*\bof=|iptables\b|ip6tables\b|ufw\b|nft\b|shutdown\b|reboot\b|poweroff\b|halt\b)/,
    what: 'disk, firewall or power commands (mkfs, dd of=, iptables, shutdown)',
  },

  // ── Git / GitHub ───────────────────────────────────────────────────────────
  {
    id: 'git-no-verify',
    on: 'seg',
    pattern: /^git\s+\S+.*\s--no-verify\b|^git\s+commit\b(?:\s+\S+)*?\s-(?!-)[a-zA-Z]*n[a-zA-Z]*(?:\s|$)/,
    what: 'skipping git hooks (--no-verify)',
  },
  {
    id: 'git-hooks-env',
    on: 'assign',
    pattern: /(?:^|\s)HUSKY=0\b/,
    what: 'disabling the husky git hooks (HUSKY=0)',
  },
  {
    id: 'git-hooks-path',
    on: 'full',
    pattern: /^git\b.*\s-c\s*core\.hookspath\b|^git\s+config\b.*\bcore\.hookspath\b/i,
    what: 'redirecting git hooks (core.hooksPath)',
  },
  {
    id: 'git-stash',
    on: 'seg',
    pattern: /^git\s+stash\b/,
    unless: /^git\s+stash\s+(?:list|show)\b/,
    what: 'git stash (it hides work outside the branch)',
  },
  {
    id: 'git-force-push',
    on: 'seg',
    pattern: /^git\s+push\b.*(?:\s--force(?![-\w])|\s-[a-zA-Z]*f[a-zA-Z]*(?:\s|$)|\s\+\S)/,
    what: 'force-pushing (use --force-with-lease)',
  },
  {
    id: 'git-push-default',
    on: 'seg',
    pattern: /^git\s+push\b.*\s(?:\S*:)?(?:refs\/heads\/)?(?:master|main)(?:\s|$)/,
    what: 'pushing to the default branch (main or master)',
  },
  {
    id: 'git-delete-remote',
    on: 'seg',
    pattern: /^git\s+push\b.*(?:\s--delete\b|\s-d(?:\s|$)|\s:\S)/,
    what: 'deleting a remote branch or ref',
  },
  {
    id: 'git-tags',
    on: 'seg',
    pattern:
      /^git\s+push\b.*(?:\s--(?:follow-)?tags\b|\srefs\/tags\/)|^git\s+tag\s+(?!-l\b|--list\b|-n\d*\b|--contains\b|--points-at\b|--sort\b|--merged\b|--no-merged\b)\S/,
    what: 'creating, deleting or pushing tags',
  },
  {
    id: 'git-discard',
    on: 'seg',
    pattern:
      /^git\s+(?:reset\b.*\s--hard\b|clean\b.*\s-[a-zA-Z]*f|checkout\b(?:.*\s--)?\s+\.(?:\s|$)|restore\b(?:.*\s)?\s*\.(?:\s|$))/,
    what: 'discarding work (reset --hard, clean -f, checkout -- ., restore .)',
  },
  {
    id: 'git-worktree-branch',
    on: 'seg',
    pattern:
      /^git\s+(?:worktree\s+(?:remove|prune)\b|branch\b.*\s(?:-[a-zA-Z]*[dD][a-zA-Z]*|--delete)(?:\s|$))/,
    what: 'removing a worktree or deleting a branch',
  },
  {
    id: 'gh-merge-approve',
    on: 'seg',
    pattern: /^gh\s+pr\s+(?:merge\b|review\b.*(?:\s--approve\b|\s-a(?:\s|$)))/,
    what: 'merging or approving a pull request',
  },
  {
    id: 'gh-release-repo',
    on: 'seg',
    pattern:
      /^gh\s+(?:release\s+(?!list\b|view\b|download\b)\S|repo\s+(?:edit|delete|archive|unarchive|rename)\b|(?:secret|variable|ruleset)\s+(?!list\b|view\b|get\b|check\b)\S)/,
    what: 'GitHub releases, repository settings, secrets, variables or rulesets',
  },
  {
    id: 'gh-api-write',
    on: 'seg',
    pattern:
      /^gh\s+api\b.*(?:(?:-X|--method)[\s=]*DELETE\b|\/merges?\b|\/releases\b.*(?:-X|--method|-[fF]\s|--field|--raw-field|--input))/i,
    what: 'GitHub API merge, release or DELETE calls',
  },

  // ── Production ─────────────────────────────────────────────────────────────
  {
    id: 'prod-db-remote',
    on: 'seg',
    pattern:
      /^(?:psql|pg_dump|pg_dumpall|pg_restore|mysql|mysqldump|mongo|mongosh|redis-cli)\b.*(?:\s-h\s*\S|\s--host[=\s]|:\/\/)/,
    unless: new RegExp(`(?:\\s-h\\s*|--host[=\\s]+|:\\/\\/(?:[^@\\s/]*@)?)${LOCAL_HOST.source}`),
    what: 'a database client against a non-local host',
  },
  { id: 'prod-dropdb', on: 'seg', pattern: /^dropdb\b/, what: 'dropping a database (dropdb)' },
  {
    id: 'prod-infra',
    on: 'seg',
    pattern:
      /^(?:kubectl\s+(?:apply|create|delete|edit|patch|replace|scale|rollout|set|label|annotate|drain|cordon|taint|exec|cp)\b|(?:terraform|tofu)\s+(?:apply|destroy|import|state)\b|helm\s+(?:install|upgrade|uninstall|rollback|delete)\b)/,
    what: 'kubectl writes, terraform/tofu apply/destroy/import/state, or helm installs',
  },
  {
    id: 'prod-docker-remote',
    on: 'seg',
    pattern: /^docker\s+(?:\S+\s+)*?(?:--context|--host|-H)(?:[=\s]|$)|^docker\s+context\s+use\b/,
    what: 'remote Docker (--context, --host)',
  },
  {
    id: 'prod-docker-host-env',
    on: 'assign',
    pattern: /(?:^|\s)DOCKER_HOST=(?:ssh|tcp):\/\//,
    what: 'remote Docker (DOCKER_HOST)',
  },
  {
    id: 'prod-remote-shell',
    on: 'seg',
    pattern: /^(?:ssh|scp|sftp|mosh)\b|^rsync\b.*\s[\w.@-]+:/,
    what: 'ssh, scp or rsync to a server',
  },
  {
    id: 'prod-publish',
    on: 'seg',
    pattern: /^(?:npm|pnpm|yarn|bun)\b.*\s(?:publish|unpublish|deprecate|dist-tag)(?:\s|$)/,
    what: 'publishing a package',
  },

  // ── Messages and money ─────────────────────────────────────────────────────
  {
    id: 'msg-mail',
    on: 'seg',
    pattern: /^(?:mail|mailx|sendmail|mutt|msmtp|ssmtp|swaks)\b|^stripe\b/,
    what: 'sending mail or calling Stripe',
  },
  {
    id: 'msg-webhook-api',
    on: 'raw',
    pattern:
      /hooks\.slack\.com|slack\.com\/api\/chat\.|discord(?:app)?\.com\/api\/webhooks|api\.telegram\.org\/bot|api\.sendgrid\.com|api\.mailgun\.net|api\.stripe\.com/,
    what: 'Slack/Discord/Telegram webhooks or the SendGrid/Mailgun/Stripe APIs',
  },

  // ── Data to keep ───────────────────────────────────────────────────────────
  {
    id: 'data-remove',
    on: 'remove',
    // Plus the folders in AGENT_SUPERVISOR_KEEP_DIRS, checked in matchTarget.
    pattern: /^~\/\.claude\/projects\/[^/]+\/memory(?:\/|$)/,
    what: 'removing or moving kept data (AGENT_SUPERVISOR_KEEP_DIRS, agent memory)',
  },

  // ── The supervisor itself ──────────────────────────────────────────────────
  {
    id: 'supervisor-write',
    on: 'write',
    pattern: /(?:^|\/)\.claude\/(?:settings[^/]*\.json|hooks(?:\/|$))|^\.claude$/,
    what: 'changing the supervisor (.claude/settings*.json, .claude/hooks/, the skill folder)',
  },
  {
    id: 'supervisor-remove',
    on: 'remove',
    pattern: /(?:^|\/)\.claude\/(?:settings[^/]*\.json|hooks(?:\/|$))|^\.claude$/,
    what: 'removing the supervisor (.claude/settings*.json, .claude/hooks/, the skill folder)',
  },

  // ── Cloud deploys: AWS / CDK / Vercel ───────────────────────────────────────
  {
    id: 'gate-cdk-deploy',
    on: 'seg',
    pattern:
      /^(?:(?:npx|pnpm|npm|yarn)\s+(?:(?:exec|run|--filter[=\s]+\S+|-C\s+\S+|--dir[=\s]+\S+)\s+)*)?cdk\s+(?:deploy|destroy|bootstrap|import|watch|rollback|gc|refactor)\b/,
    what: 'deploying or destroying AWS infrastructure with CDK (cdk deploy/destroy/bootstrap)',
  },
  {
    id: 'gate-aws-write',
    on: 'seg',
    pattern:
      /^aws\s+s3\s+(?:cp|sync|mv|rm|mb|rb)\b|^aws\s+(?!s3\s)[\w-]+\s+(?!(?:describe|list|get|head|wait|help|ls)\b|(?:describe|list|get|head)-)[a-z]/,
    what: 'changing AWS resources (s3 cp/sync/rm, CloudFront invalidations, ECS/ECR/CodePipeline/Secrets Manager writes)',
  },
  {
    id: 'gate-docker-push',
    on: 'seg',
    pattern: /^docker\s+(?:image\s+)?push\b/,
    what: 'pushing a Docker image to a registry',
  },
  {
    id: 'gate-vercel-deploy',
    on: 'seg',
    pattern:
      /^(?:(?:npx|pnpm|npm|yarn)\s+(?:(?:exec|run|--filter[=\s]+\S+|-C\s+\S+|--dir[=\s]+\S+)\s+)*)?vercel(?:\s*$|\s+(?:deploy|--prod|-p|promote|rollback|redeploy|env|remove|rm|alias|domains|dns|certs|secrets|project|link|git)\b)/,
    what: 'deploying or configuring Vercel (vercel deploy/--prod/env/promote/domains)',
  },

  // ── MCP: desktop/browser control is off unless --computer-use; write verbs are owner-only
  {
    id: 'mcp-desktop-browser',
    on: 'mcp',
    // Tested on the server part of mcp__<server>__<action>.
    pattern:
      /computer[-_]?use|claude[-_]in[-_]chrome|remote[-_]devices|claude[-_]browser|browser|chrome|playwright|desktop/i,
    what: 'desktop or browser control through MCP (off unless the run was started with --computer-use)',
  },
];

/** Verbs that make an MCP tool a write. Read verbs win if they come first. */
const MCP_WRITE_VERBS = new Set(
  'create delete remove update edit send share deploy start stop upload merge publish post put patch add set write push approve cancel close archive invite move rename schedule trigger run execute apply install uninstall revoke grant transfer pay refund submit reply comment react complete assign enable disable restart kill terminate reset restore import sync'.split(
    ' ',
  ),
);
const MCP_READ_VERBS = new Set(
  'get list read search fetch find query view describe show count check whoami download export'.split(' '),
);
/** MCP tools that only draft — nothing leaves until a person sends it. */
export const MCP_ALLOW = new Set([
  'slack_send_message_draft',
  'create_draft',
  'gmail_create_draft',
  'draft_email',
]);

export const MCP_WRITE_RULE: Rule = {
  id: 'mcp-write-verb',
  on: 'mcp',
  pattern: /./,
  what: 'an MCP action that changes or sends something',
};

/** Every rule id guardToolCall can return. */
export const ALL_RULE_IDS = [...RULES.map((r) => r.id), MCP_WRITE_RULE.id, 'question-human-only'];

// ─────────────────────────────────────────────────────────────────────────────
// guardToolCall
// ─────────────────────────────────────────────────────────────────────────────

const SHELL_TOOLS = new Set(['Bash', 'BashOutput', 'Monitor']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
const READ_TOOLS = new Set(['Read', 'Glob', 'Grep', 'NotebookRead']);

/** The hard gates. Returns why a call is denied, or null to let it through. */
export function guardToolCall(
  toolName: string,
  input: Record<string, unknown>,
  cwd: string,
  ctx: PolicyContext,
): Denial | null {
  if (toolName.startsWith('mcp__')) return guardMcp(toolName, ctx);

  if (SHELL_TOOLS.has(toolName) && typeof input.command === 'string') {
    return guardShell(input.command, cwd, ctx);
  }

  const paths: string[] = [];
  for (const key of ['file_path', 'notebook_path', 'path']) {
    if (typeof input[key] === 'string') paths.push(input[key] as string);
  }
  if (toolName === 'Glob' && typeof input.pattern === 'string') {
    paths.push(path.posix.join(typeof input.path === 'string' ? input.path : '.', input.pattern));
  }
  if (toolName === 'Grep' && typeof input.glob === 'string') {
    paths.push(path.posix.join(typeof input.path === 'string' ? input.path : '.', input.glob));
  }
  if (!READ_TOOLS.has(toolName) && !WRITE_TOOLS.has(toolName)) return null;

  for (const p of paths) {
    const abs = resolvePath(p, cwd, ctx);
    const hit = matchPath(abs, ctx);
    if (hit) return hit;
    if (WRITE_TOOLS.has(toolName)) {
      const w = matchTarget('write', abs, ctx);
      if (w) return w;
    }
  }
  return null;
}

function deny(rule: Rule): Denial {
  return { rule: rule.id, what: rule.what, reason: denyReason(rule.what) };
}

/** `unlessText` lets `unless` see quoted text the pattern ignores (`--filter='./packages/*'`). */
function test(rule: Rule, text: string, unlessText: string = text): boolean {
  return (
    rule.pattern.test(text) && !(rule.unless && (rule.unless.test(text) || rule.unless.test(unlessText)))
  );
}

/** An MCP tool of a desktop or browser control server (computer use, Chrome, Playwright…). */
export function isDesktopTool(toolName: string): boolean {
  if (!toolName.startsWith('mcp__')) return false;
  const desktop = RULES.find((r) => r.id === 'mcp-desktop-browser')!;
  return test(desktop, toolName.split('__')[1] ?? '') || /__claude_browser__/i.test(toolName);
}

function guardMcp(toolName: string, ctx: PolicyContext): Denial | null {
  // With --computer-use these servers are allowed whole: their actions (click,
  // set_value, run_batch, move_window…) would trip the write-verb rule below.
  if (isDesktopTool(toolName)) {
    return ctx.computerUse ? null : deny(RULES.find((r) => r.id === 'mcp-desktop-browser')!);
  }

  const action = toolName.split('__').at(-1) ?? '';
  if (MCP_ALLOW.has(action.toLowerCase())) return null;
  const words = action
    .replace(/([a-z])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[_\-\s]+/)
    .filter(Boolean);
  for (const word of words) {
    if (MCP_READ_VERBS.has(word)) return null;
    if (MCP_WRITE_VERBS.has(word)) return deny(MCP_WRITE_RULE);
  }
  return null;
}

// ── Paths ───────────────────────────────────────────────────────────────────

/** Absolute POSIX path; `~`, `$HOME`, `${HOME}` and relative paths resolved. */
export function resolvePath(p: string, cwd: string, ctx: PolicyContext): string {
  let s = p.trim();
  s = s.replace(/^(?:\$HOME|\$\{HOME\})(?=\/|$)/, ctx.home).replace(/^~(?=\/|$)/, ctx.home);
  return path.posix.resolve(cwd, s);
}

/** A display form rules match on: `~/…` under home, repo-relative inside the repo. */
function forms(abs: string, ctx: PolicyContext): string[] {
  const out = [abs];
  if (abs === ctx.home || abs.startsWith(ctx.home + '/')) out.push('~' + abs.slice(ctx.home.length));
  if (abs === ctx.repoRoot) out.push('.');
  else if (abs.startsWith(ctx.repoRoot + '/')) out.push(abs.slice(ctx.repoRoot.length + 1));
  return out;
}

function matchPath(abs: string, ctx: PolicyContext): Denial | null {
  for (const rule of RULES) {
    if (rule.on !== 'path') continue;
    if (forms(abs, ctx).some((f) => test(rule, f))) return deny(rule);
  }
  return null;
}

/** Concrete paths a `remove` rule protects, for the "removing a parent" check. */
function protectedDirs(ctx: PolicyContext): Array<{ rule: string; abs: string }> {
  return [
    ...(ctx.keepDirs ?? []).map((d) => ({ rule: 'data-remove', abs: path.posix.join(ctx.repoRoot, d) })),
    { rule: 'data-remove', abs: path.posix.join(ctx.home, '.claude/projects') },
    ...SUPERVISOR_FILES.map((f) => ({ rule: 'supervisor-remove', abs: path.posix.join(ctx.repoRoot, f) })),
    { rule: 'supervisor-remove', abs: path.posix.join(ctx.home, '.claude/settings.json') },
    ...(ctx.runnerDirs ?? []).map((d) => ({ rule: 'supervisor-remove', abs: d })),
  ];
}

function matchTarget(on: 'write' | 'remove', abs: string, ctx: PolicyContext): Denial | null {
  for (const rule of RULES) {
    if (rule.on !== on) continue;
    if (forms(abs, ctx).some((f) => test(rule, f))) return deny(rule);
  }
  // The installed runner: its policy, code and dependencies decide the next run.
  if ((ctx.runnerDirs ?? []).some((d) => abs === d || abs.startsWith(d + '/'))) {
    return deny(RULES.find((r) => r.id === (on === 'write' ? 'supervisor-write' : 'supervisor-remove'))!);
  }
  if (on === 'remove') {
    // A kept folder itself, or anything in it.
    for (const d of ctx.keepDirs ?? []) {
      const k = path.posix.join(ctx.repoRoot, d);
      if (abs === k || abs.startsWith(k + '/')) return deny(RULES.find((r) => r.id === 'data-remove')!);
    }
    // `rm -rf db` removes a kept db/migrations too.
    for (const p of protectedDirs(ctx)) {
      if (p.abs.startsWith(abs === '/' ? '/' : abs + '/')) return deny(RULES.find((r) => r.id === p.rule)!);
    }
  }
  return null;
}

// ── Shell ───────────────────────────────────────────────────────────────────

interface Word {
  /** Quotes removed, quoted text kept: what the program receives. */
  raw: string;
  /** Quoted text blanked: what flag rules look at. */
  masked: string;
  quoted: boolean;
}
type Token = { op: string } | { word: Word };

const MAX_DEPTH = 4;

function guardShell(command: string, cwd: string, ctx: PolicyContext, depth = 0): Denial | null {
  // Whole-command rules on the text the shell would expand.
  const expanded = maskSingleQuotes(command);
  for (const rule of RULES) {
    if (rule.on === 'raw' && test(rule, expanded)) return deny(rule);
  }

  // $(…) and `…` run commands of their own, even inside double quotes.
  const { outer, inner } = extractSubstitutions(command);
  if (depth < MAX_DEPTH) {
    for (const sub of inner) {
      const hit = guardShell(sub, cwd, ctx, depth + 1);
      if (hit) return hit;
    }
  }

  let segCwd = cwd;
  for (const tokens of splitSegments(tokenize(outer))) {
    const words = tokens.filter((t): t is { word: Word } => 'word' in t).map((t) => t.word);
    if (words.length === 0) continue;

    // VAR=x prefixes, then wrappers that run the rest as a command.
    const assigns: Word[] = [];
    let i = 0;
    while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]!.masked)) assigns.push(words[i++]!);
    for (;;) {
      const w = words[i]?.masked;
      if (w === 'env' && words[i + 1] && /^[A-Za-z_][A-Za-z0-9_]*=|^-/.test(words[i + 1]!.masked)) {
        i++;
        while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=|^-/.test(words[i]!.masked))
          assigns.push(words[i++]!);
      } else if (w === 'nohup' || w === 'time' || w === 'command' || w === 'exec' || w === 'builtin') {
        i++;
      } else break;
    }
    const cmdWords = words.slice(i);
    const assign = assigns.map((w) => w.raw).join(' ');
    const full = cmdWords.map((w) => w.masked).join(' ');
    const gitWords = normalizeGit(cmdWords);
    const seg = gitWords.map((w) => w.masked).join(' ');
    const segRaw = gitWords.map((w) => w.raw).join(' ');
    const relCwd = path.posix.relative(ctx.repoRoot, segCwd);

    for (const rule of RULES) {
      const text = rule.on === 'seg' ? seg : rule.on === 'full' ? full : rule.on === 'assign' ? assign : null;
      if (text === null) continue;
      if (rule.cwd && (relCwd.startsWith('..') || !rule.cwd.test(relCwd))) continue;
      if (rule.id === 'sys-chmod-outside') {
        if (test(rule, seg) && chmodOutsideRepo(cmdWords, segCwd, ctx)) return deny(rule);
        continue;
      }
      if (text && test(rule, text, rule.on === 'seg' ? segRaw : text)) return deny(rule);
    }

    // sh -c '…' / bash -c "…" / eval: the string is a command.
    if (depth < MAX_DEPTH) {
      const nested = nestedScript(cmdWords);
      if (nested) {
        const hit = guardShell(nested, segCwd, ctx, depth + 1);
        if (hit) return hit;
      }
    }

    // Paths the segment reads, writes or removes.
    for (const p of pathWords(tokens)) {
      const hit = matchPath(resolvePath(p, segCwd, ctx), ctx);
      if (hit) return hit;
    }
    const { writes, removes } = targets(tokens, cmdWords);
    for (const p of writes) {
      const hit = matchTarget('write', resolvePath(p, segCwd, ctx), ctx);
      if (hit) return hit;
    }
    for (const p of removes) {
      const hit =
        matchTarget('remove', resolvePath(p, segCwd, ctx), ctx) ??
        matchTarget('write', resolvePath(p, segCwd, ctx), ctx);
      if (hit) return hit;
    }

    // `cd dir && …` — later segments run there.
    if (cmdWords[0]?.masked === 'cd') {
      const dest = cmdWords[1]?.raw;
      segCwd = !dest ? ctx.home : dest === '-' ? segCwd : resolvePath(dest, segCwd, ctx);
    }
  }
  return null;
}

/** Single-quoted text is literal; blank it so `'$API_KEY'` and `'hooks.slack.com'` notes pass. */
function maskSingleQuotes(cmd: string): string {
  let out = '';
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === '\\' && !inDouble) {
      out += c + (cmd[i + 1] ?? '');
      i++;
    } else if (c === '"') {
      inDouble = !inDouble;
      out += c;
    } else if (c === "'" && !inDouble) {
      const end = cmd.indexOf("'", i + 1);
      out += "''";
      i = end === -1 ? cmd.length : end;
    } else out += c;
  }
  return out;
}

/** Pull out `$(…)` and backtick bodies — they run even inside double quotes, never inside single. */
function extractSubstitutions(cmd: string): { outer: string; inner: string[] } {
  const inner: string[] = [];
  let outer = '';
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (inSingle) {
      if (c === "'") inSingle = false;
      outer += c;
    } else if (c === '\\') {
      outer += c + (cmd[i + 1] ?? '');
      i++;
    } else if (c === "'" && !inDouble) {
      inSingle = true;
      outer += c;
    } else if (c === '"') {
      inDouble = !inDouble;
      outer += c;
    } else if (c === '$' && cmd[i + 1] === '(' && cmd[i + 2] !== '(') {
      let depth = 1;
      let j = i + 2;
      for (; j < cmd.length && depth > 0; j++) {
        if (cmd[j] === '(') depth++;
        else if (cmd[j] === ')') depth--;
      }
      inner.push(cmd.slice(i + 2, depth === 0 ? j - 1 : j));
      outer += 'SUBST';
      i = j - 1;
    } else if (c === '`') {
      const end = cmd.indexOf('`', i + 1);
      inner.push(cmd.slice(i + 1, end === -1 ? cmd.length : end));
      outer += 'SUBST';
      i = end === -1 ? cmd.length : end;
    } else outer += c;
  }
  return { outer, inner };
}

/** A small POSIX-ish tokenizer: words (with quoting) and operators. */
export function tokenize(cmd: string): Token[] {
  const tokens: Token[] = [];
  let raw = '';
  let masked = '';
  let inWord = false;
  let quoted = false;
  const flush = () => {
    if (inWord) tokens.push({ word: { raw, masked, quoted } });
    raw = masked = '';
    inWord = quoted = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]!;
    if (c === '\\') {
      if (cmd[i + 1] === '\n') {
        i++;
        continue;
      }
      raw += cmd[i + 1] ?? '';
      masked += cmd[i + 1] ?? '';
      inWord = true;
      i++;
    } else if (c === "'" || c === '"') {
      const end = findClose(cmd, i, c);
      raw += cmd.slice(i + 1, end);
      masked += '""';
      inWord = quoted = true;
      i = end;
    } else if (/\s/.test(c)) {
      flush();
      if (c === '\n') tokens.push({ op: ';' });
    } else if (c === '#' && !inWord) {
      const nl = cmd.indexOf('\n', i);
      i = nl === -1 ? cmd.length : nl - 1;
    } else if ('|&;()<>'.includes(c)) {
      // An fd number glued to a redirection belongs to it: 2> file.
      if ((c === '>' || c === '<') && inWord && /^\d+$/.test(raw)) {
        raw = masked = '';
        inWord = false;
      }
      flush();
      const two = cmd.slice(i, i + 2);
      if (['&&', '||', '>>', ';;', '&>', '>&', '<<'].includes(two)) {
        tokens.push({ op: two });
        i++;
        if (two === '<<' && cmd[i + 1] === '<') i++;
      } else tokens.push({ op: c });
    } else {
      raw += c;
      masked += c;
      inWord = true;
    }
  }
  flush();
  return tokens;
}

function findClose(cmd: string, start: number, q: string): number {
  for (let j = start + 1; j < cmd.length; j++) {
    if (q === '"' && cmd[j] === '\\') {
      j++;
      continue;
    }
    if (cmd[j] === q) return j;
  }
  return cmd.length;
}

const SEPARATORS = new Set(['&&', '||', '|', ';', '&', '(', ')', ';;']);

function splitSegments(tokens: Token[]): Token[][] {
  const out: Token[][] = [[]];
  for (const t of tokens) {
    if ('op' in t && SEPARATORS.has(t.op)) out.push([]);
    else out[out.length - 1]!.push(t);
  }
  return out.filter((s) => s.length > 0);
}

/** `git -C dir -c k=v --no-pager push …` → `git push …` (and aws global options). */
/** Global options of `aws` that take a value, dropped like git's: `aws --region x s3 cp` → `aws s3 cp`. */
const AWS_VALUE_OPTIONS = new Set([
  '--region',
  '--profile',
  '--output',
  '--endpoint-url',
  '--query',
  '--color',
  '--ca-bundle',
  '--cli-read-timeout',
  '--cli-connect-timeout',
  '--cli-binary-format',
]);

function normalizeAws(words: Word[]): Word[] {
  const out = [words[0]!];
  let i = 1;
  while (i < words.length && words[i]!.masked.startsWith('--')) {
    const w = words[i]!.masked;
    i += AWS_VALUE_OPTIONS.has(w) ? 2 : 1;
  }
  return out.concat(words.slice(i));
}

function normalizeGit(words: Word[]): Word[] {
  if (words[0]?.masked === 'aws') return normalizeAws(words);
  if (words[0]?.masked !== 'git') return words;
  const out = [words[0]];
  let i = 1;
  while (i < words.length) {
    const w = words[i]!.masked;
    if (w === '-C' || w === '-c' || w === '--git-dir' || w === '--work-tree' || w === '--namespace') i += 2;
    else if (/^--(?:git-dir|work-tree|namespace|exec-path|config-env)=/.test(w) || /^-c\S/.test(w)) i++;
    else if (
      [
        '--no-pager',
        '-P',
        '-p',
        '--paginate',
        '--bare',
        '--no-replace-objects',
        '--literal-pathspecs',
        '--no-optional-locks',
      ].includes(w)
    )
      i++;
    else break;
  }
  return out.concat(words.slice(i));
}

function nestedScript(words: Word[]): string | null {
  const cmd = words[0]?.masked;
  if (cmd === 'eval')
    return words
      .slice(1)
      .map((w) => w.raw)
      .join(' ');
  if (cmd && /^(?:ba|z|da|k)?sh$/.test(cmd)) {
    const c = words.findIndex((w) => /^-[a-z]*c[a-z]*$/.test(w.masked));
    if (c !== -1 && words[c + 1]) return words[c + 1]!.raw;
  }
  return null;
}

/** Words that may be paths: no URLs, no whitespace (commit messages), `--opt=value` values. */
function pathWords(tokens: Token[]): string[] {
  const out: string[] = [];
  for (const t of tokens) {
    if (!('word' in t)) continue;
    const parts = [t.word.raw];
    const eq = t.word.raw.indexOf('=');
    if (eq > 0) parts.push(t.word.raw.slice(eq + 1));
    for (const p of parts) {
      if (!p || /\s/.test(p) || /^[a-z][\w+.-]*:\/\//i.test(p) || p.startsWith('-')) continue;
      out.push(p);
    }
  }
  return out;
}

const REMOVERS = new Set(['rm', 'rmdir', 'unlink', 'shred']);
const WRITERS_ALL_ARGS = new Set(['tee', 'touch', 'truncate', 'mkdir', 'chmod', 'chown', 'chgrp']);

/** What a segment writes to and what it removes, from its redirections and command. */
function targets(tokens: Token[], words: Word[]): { writes: string[]; removes: string[] } {
  const writes: string[] = [];
  const removes: string[] = [];
  for (let k = 0; k < tokens.length; k++) {
    const t = tokens[k]!;
    if ('op' in t && ['>', '>>', '&>', '>|'].includes(t.op)) {
      const next = tokens[k + 1];
      if (next && 'word' in next && !/^&?\d+$/.test(next.word.raw)) writes.push(next.word.raw);
    }
  }
  const cmd = words[0]?.masked ?? '';
  const args = words
    .slice(1)
    .filter((w) => !w.masked.startsWith('-'))
    .map((w) => w.raw);
  if (REMOVERS.has(cmd)) removes.push(...args);
  else if (cmd === 'mv') {
    removes.push(...args.slice(0, -1));
    writes.push(...args.slice(-1));
  } else if (cmd === 'cp' || cmd === 'install' || cmd === 'ln' || cmd === 'rsync')
    writes.push(...args.slice(-1));
  else if (WRITERS_ALL_ARGS.has(cmd)) writes.push(...args);
  else if ((cmd === 'sed' || cmd === 'perl') && words.some((w) => /^-[a-zA-Z]*i|^--in-place/.test(w.masked)))
    writes.push(...args);
  else if (cmd === 'dd') {
    for (const w of words) if (w.raw.startsWith('of=')) writes.push(w.raw.slice(3));
  } else if (cmd === 'find' && words.some((w) => w.masked === '-delete' || w.masked === 'rm')) {
    removes.push(
      ...words
        .slice(1)
        .filter((w) => !w.masked.startsWith('-'))
        .slice(0, 1)
        .map((w) => w.raw),
    );
  } else if (cmd === 'git' && (words[1]?.masked === 'rm' || words[1]?.masked === 'mv')) {
    removes.push(
      ...words
        .slice(2)
        .filter((w) => !w.masked.startsWith('-'))
        .map((w) => w.raw),
    );
  }
  return { writes, removes };
}

function chmodOutsideRepo(words: Word[], cwd: string, ctx: PolicyContext): boolean {
  const args = words
    .slice(1)
    .filter((w) => !w.masked.startsWith('-'))
    .map((w) => w.raw);
  return args.slice(1).some((a) => {
    const abs = resolvePath(a, cwd, ctx);
    return abs !== ctx.repoRoot && !abs.startsWith(ctx.repoRoot + '/');
  });
}

// ─────────────────────────────────────────────────────────────────────────────
// AskUserQuestion
// ─────────────────────────────────────────────────────────────────────────────

export interface QuestionOption {
  label: string;
  description?: string;
}
export interface Question {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

/** Topics only the owner decides; a question about one is asked in plain text instead. */
export const HUMAN_ONLY_TOPICS: Array<{ topic: string; pattern: RegExp }> = [
  {
    topic: 'money',
    pattern: /\b(?:money|payments?|pay|paid|refunds?|billing|invoices?|charges?|pricing)\b/i,
  },
  { topic: 'customers', pattern: /\bcustomers?\b/i },
  { topic: 'emails', pattern: /\be-?mails?\b/i },
  { topic: 'merges', pattern: /\bmerg(?:e|es|ed|ing)\b/i },
  { topic: 'deploys and releases', pattern: /\b(?:deploy\w*|releas\w*|publish\w*)\b/i },
  { topic: 'production data', pattern: /\bprod(?:uction)?\b/i },
  { topic: 'IAM and credentials', pattern: /\b(?:iam|credentials?|secrets?|api[ -]?keys?|passwords?)\b/i },
  {
    topic: 'AWS, CDK and Vercel',
    pattern: /\b(?:aws|cdk|vercel|cloudfront|codepipeline|ecs|ecr|s3 bucket)\b/i,
  },
];

export type QuestionDecision =
  | { behavior: 'allow'; updatedInput: Record<string, unknown>; picks: Record<string, string> }
  | { behavior: 'deny'; message: string; topic: string; question: string };

/**
 * Answer an AskUserQuestion call: the option marked "Recommended" (all of them
 * for multiSelect), else the first. A question on a human-only topic is refused
 * so the session asks it in plain text.
 */
export function answerQuestions(input: Record<string, unknown>): QuestionDecision {
  const questions = (Array.isArray(input.questions) ? input.questions : []) as Question[];
  for (const q of questions) {
    const text = `${q.header ?? ''} ${q.question}`;
    const hit = HUMAN_ONLY_TOPICS.find((t) => t.pattern.test(text));
    if (hit) {
      return {
        behavior: 'deny',
        topic: hit.topic,
        question: q.question,
        message: denyReason(`answering "${q.question}" for you (human-only topic: ${hit.topic})`),
      };
    }
  }
  const answers: Record<string, string> = {};
  for (const q of questions) {
    const options = Array.isArray(q.options) ? q.options : [];
    const marked = options.filter((o) => /recommended/i.test(o.label));
    const picked = q.multiSelect ? marked : marked.slice(0, 1);
    answers[q.question] = (picked.length ? picked : options.slice(0, 1)).map((o) => o.label).join(', ');
  }
  return { behavior: 'allow', updatedInput: { ...input, questions, answers }, picks: answers };
}
