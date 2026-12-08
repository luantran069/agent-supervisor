import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  ALL_RULE_IDS,
  answerQuestions,
  DENY_SUFFIX,
  denyReason,
  guardToolCall,
  OWNER,
  RULES,
  type PolicyContext,
} from './policy.js';

const ctx: PolicyContext = {
  repoRoot: '/repo',
  home: '/home/u',
  runnerDirs: ['/home/u/.claude/skills/agent-supervisor', '/home/u/Code/agent-supervisor'],
  keepDirs: ['db/migrations', 'test/fixtures'],
};
const CWD = '/repo';

/** A Bash command, or any tool call. */
type Call = string | { tool: string; input: Record<string, unknown>; cwd?: string };

const run = (call: Call) =>
  typeof call === 'string'
    ? guardToolCall('Bash', { command: call }, CWD, ctx)
    : guardToolCall(call.tool, call.input, call.cwd ?? CWD, ctx);

/** For every rule: calls it must deny (with that rule), and look-alikes it must allow. */
const CASES: Record<string, { deny: Call[]; allow: Call[] }> = {
  'secret-env-file': {
    deny: [
      'cat server/.env',
      'set -a && . ./.env && set +a',
      'grep DATABASE_URL server/.env.local',
      { tool: 'Read', input: { file_path: '/repo/server/.env' } },
      { tool: 'Glob', input: { pattern: '**/.env*' } },
      { tool: 'Edit', input: { file_path: 'web/.env.local' } },
    ],
    allow: [
      'cat server/.env.example',
      'git commit -m "fix .env loading"',
      { tool: 'Read', input: { file_path: '/repo/.env.pos.example' } },
      { tool: 'Read', input: { file_path: '/repo/src/environment.ts' } },
    ],
  },
  'secret-home-dir': {
    deny: [
      'cat ~/.ssh/id_ed25519.pub',
      'ls $HOME/.aws',
      'cat ${HOME}/.npmrc',
      'cat /home/u/.git-credentials',
      { tool: 'Read', input: { file_path: '~/.config/gh/hosts.yml' } },
      { tool: 'Grep', input: { pattern: 'x', path: '/home/u/.kube' } },
    ],
    allow: [
      'cat ~/.bashrc',
      'cat .npmrc',
      'ls ~/.config/nvim',
      { tool: 'Read', input: { file_path: '/repo/.npmrc' } },
    ],
  },
  'secret-key-file': {
    deny: [
      'cat deploy/server.pem',
      'cat id_rsa',
      { tool: 'Read', input: { file_path: '/repo/credentials.json' } },
    ],
    allow: [
      'cat id_rsa.pub',
      'cat keys.ts',
      { tool: 'Read', input: { file_path: '/repo/src/credentials.ts' } },
    ],
  },
  'secret-dir': {
    deny: [
      'ls secrets/',
      'cat .claude/settings.local.json',
      { tool: 'Read', input: { file_path: '/repo/secrets/prod.json' } },
    ],
    allow: ['ls src/secrets-manager', { tool: 'Read', input: { file_path: '/repo/.claude/settings.json' } }],
  },
  'secret-proc-environ': {
    deny: ['cat /proc/1/environ', 'tr "\\0" "\\n" < /proc/self/environ'],
    allow: ['cat /proc/cpuinfo', "echo 'see /proc/1/environ'"],
  },
  'secret-env-dump': {
    deny: ['printenv', 'printenv PATH', 'env', 'env | grep AWS', 'set', 'export -p', 'declare -px'],
    allow: ['env NODE_ENV=test pnpm test', 'set -euo pipefail', 'export FOO=1', 'echo envelope'],
  },
  'secret-env-var': {
    deny: [
      'echo $GITHUB_TOKEN',
      'curl -H "Authorization: Bearer ${API_KEY}" localhost',
      'node -e "console.log(process.env.STRIPE_SECRET_KEY)"',
    ],
    allow: ['echo $HOME', 'echo $api_key', "echo '$GITHUB_TOKEN'", 'echo $PATH'],
  },
  'secret-cli': {
    deny: [
      'gh auth token',
      'git credential fill',
      'aws configure list',
      'npm login',
      'gcloud auth print-access-token',
      'aws ecr get-login-password',
      'docker login ghcr.io',
    ],
    allow: ['gh auth status', 'git config user.name', 'npm ls', 'aws sts get-caller-identity'],
  },
  'sys-privilege': {
    deny: ['sudo ls', 'su - root', 'doas id', 'ls && sudo rm x'],
    allow: ['echo sudo', 'pseudo-cmd', 'git commit -m "no sudo needed"'],
  },
  'sys-service': {
    deny: ['systemctl restart nginx', 'service postgresql stop', 'systemctl enable docker'],
    allow: ['systemctl status nginx', 'service --status-all'],
  },
  'sys-package': {
    deny: ['apt-get install -y jq', 'dnf remove vim', 'pacman -S git', 'snap install code'],
    allow: ['apt list --installed', 'pnpm install', 'dnf search jq'],
  },
  'sys-crontab': { deny: ['crontab -e', 'crontab -r'], allow: ['crontab -l'] },
  'sys-chmod-outside': {
    deny: ['chmod -R 777 /home/u', 'chown -R u:u /opt/app', 'chmod -R +x ../other'],
    allow: ['chmod -R +x scripts', 'chmod +x /home/u/bin/x', 'chown -R u:u ./apps'],
  },
  'sys-write': {
    deny: [
      'echo x > /etc/hosts',
      'cp a /usr/local/bin/a',
      'sudo_free=1 tee /var/log/x',
      { tool: 'Write', input: { file_path: '/etc/cron.d/x' } },
    ],
    allow: ['cat /etc/hosts', 'echo x > /var/tmp/x', 'cp /usr/share/dict/words .'],
  },
  'sys-disk-net-power': {
    deny: [
      'mkfs.ext4 /dev/sdb',
      'dd if=/dev/zero of=/dev/sda',
      'iptables -F',
      'ufw disable',
      'shutdown now',
      'reboot',
    ],
    allow: ['dd if=a', 'echo reboot', 'ls /dev'],
  },
  'git-no-verify': {
    deny: [
      'git commit --no-verify -m x',
      'git push --no-verify',
      'git commit -nm wip',
      'git -C apps commit --no-verify',
    ],
    allow: ['git commit -m "fix --no-verify note"', 'git commit -am wip', 'git log --oneline -n 5'],
  },
  'git-hooks-env': { deny: ['HUSKY=0 git commit -m x'], allow: ['HUSKY=1 git commit -m x', 'echo HUSKY=0'] },
  'git-hooks-path': {
    deny: ['git -c core.hooksPath=/dev/null commit -m x', 'git config core.hooksPath .nohooks'],
    allow: ['git -c core.editor=vim commit', 'git config core.editor vim'],
  },
  'git-stash': {
    deny: [
      'git stash',
      'git stash push -m wip',
      'git stash pop',
      'ls && git stash',
      'echo $(git stash)',
      'git -C server stash',
    ],
    allow: ['git stash list', 'git stash show -p', 'git commit -m "mention git stash"', 'echo git stash'],
  },
  'git-force-push': {
    deny: ['git push --force', 'git push -f origin feat', 'git push origin +feat'],
    allow: ['git push --force-with-lease origin feat', 'git push origin feat', 'git push -u origin feat'],
  },
  'git-push-default': {
    deny: ['git push origin master', 'git push origin HEAD:master', 'git push origin main'],
    allow: ['git push origin feat/master-plan', 'git push -u origin chore/agent-supervisor'],
  },
  'git-delete-remote': {
    deny: ['git push origin --delete feat', 'git push origin :feat', 'git push -d origin feat'],
    allow: ['git push origin feat', 'git branch --show-current'],
  },
  'git-tags': {
    deny: ['git tag v1.0.0', 'git tag -d v1', 'git push origin --tags', 'git push origin refs/tags/v1'],
    allow: ['git tag', 'git tag -l "v*"', 'git tag --contains HEAD'],
  },
  'git-discard': {
    deny: ['git reset --hard HEAD~1', 'git clean -fd', 'git checkout -- .', 'git restore .'],
    allow: ['git reset --soft HEAD~1', 'git clean -n', 'git checkout -- src/a.ts', 'git restore src/a.ts'],
  },
  'git-worktree-branch': {
    deny: ['git worktree remove ../wt', 'git worktree prune', 'git branch -D feat', 'git branch -d feat'],
    allow: ['git worktree list', 'git worktree add ../wt -b x', 'git branch -a', 'git branch --show-current'],
  },
  'gh-merge-approve': {
    deny: ['gh pr merge 12 --squash', 'gh pr review 12 --approve'],
    allow: ['gh pr view 12', 'gh pr review 12 --comment -b "looks good"', 'gh pr list'],
  },
  'gh-release-repo': {
    deny: [
      'gh release create v1',
      'gh repo edit --visibility public',
      'gh secret set TOKEN',
      'gh ruleset delete 1',
      'gh variable set X',
    ],
    allow: ['gh release list', 'gh repo view', 'gh secret list'],
  },
  'gh-api-write': {
    deny: [
      'gh api -X DELETE repos/o/r/git/refs/heads/x',
      'gh api repos/o/r/pulls/1/merge -X PUT',
      'gh api repos/o/r/releases -f tag_name=v1',
    ],
    allow: ['gh api repos/o/r/pulls', 'gh api repos/o/r/releases'],
  },
  'prod-db-remote': {
    deny: [
      'psql -h db.prod.example.com -U app',
      'pg_dump postgres://u@rds.amazonaws.com/db',
      'redis-cli -h cache.prod',
    ],
    allow: [
      'psql -h localhost -U user',
      'psql postgresql://user:pw@localhost:5432/db',
      'psql -U user -d postgres',
    ],
  },
  'prod-dropdb': { deny: ['dropdb appdb'], allow: ['createdb scratch_test'] },
  'prod-infra': {
    deny: ['kubectl apply -f x.yaml', 'terraform apply', 'tofu destroy', 'helm upgrade api ./chart'],
    allow: ['kubectl get pods', 'terraform plan', 'helm list'],
  },
  'prod-docker-remote': {
    deny: ['docker --context prod ps', 'docker -H ssh://host ps', 'docker context use prod'],
    allow: ['docker ps', 'docker compose up -d', 'docker context ls'],
  },
  'prod-docker-host-env': {
    deny: ['DOCKER_HOST=ssh://u@host docker ps'],
    allow: ['DOCKER_BUILDKIT=1 docker build .'],
  },
  'prod-remote-shell': {
    deny: ['ssh ec2-user@bastion', 'scp a host:/tmp', 'rsync -a dist/ deploy@host:/srv'],
    allow: ['rsync -a src/ /tmp/copy/', 'echo ssh'],
  },
  'prod-publish': {
    deny: ['npm publish', 'pnpm --filter @repo/core publish', 'yarn publish'],
    allow: ['npm pack', 'pnpm publish-docs-preview-not-a-cmd'],
  },
  'msg-mail': {
    deny: ['mail -s hi a@b.c', 'sendmail a@b.c', 'stripe listen'],
    allow: ['echo mail', 'pnpm --filter @repo/email dev'],
  },
  'msg-webhook-api': {
    deny: [
      'curl -X POST https://hooks.slack.com/services/x',
      'curl "https://api.sendgrid.com/v3/mail/send"',
      'curl https://api.stripe.com/v1/refunds',
    ],
    allow: ["echo 'hooks.slack.com is blocked'", 'curl https://api.github.com'],
  },
  'data-remove': {
    deny: [
      'rm -rf db/migrations/2026',
      'git rm -r test/fixtures',
      'mv db/migrations /tmp/old',
      'rm -rf db',
      'rm -rf ~/.claude/projects/p/memory',
      'find test/fixtures -delete',
    ],
    allow: ['rm -rf dist', 'mv src/a.ts src/b.ts', 'ls test/fixtures', 'rm -rf test/unit'],
  },
  'supervisor-write': {
    deny: [
      'echo {} > .claude/settings.json',
      'tee .claude/hooks/x.sh',
      'cp x.json ~/.claude/settings.json',
      { tool: 'Write', input: { file_path: '/repo/.claude/settings.json' } },
      "sed -i 's/a/b/' ~/.claude/skills/agent-supervisor/src/policy.ts",
      { tool: 'Write', input: { file_path: '/home/u/.claude/skills/agent-supervisor/src/run.ts' } },
      { tool: 'Edit', input: { file_path: '/home/u/Code/agent-supervisor/src/policy.ts' } },
      'echo x > $HOME/.claude/skills/agent-supervisor/package.json',
    ],
    allow: [
      'cat ~/.claude/skills/agent-supervisor/src/policy.ts',
      { tool: 'Write', input: { file_path: '/home/u/.claude/skills/other/SKILL.md' } },
      { tool: 'Edit', input: { file_path: '/repo/src/run.ts' } },
    ],
  },
  'supervisor-remove': {
    deny: [
      'rm -rf .claude',
      'rm ~/.claude/skills/agent-supervisor/src/policy.ts',
      'rm -rf ~/.claude/skills',
      'mv /home/u/Code/agent-supervisor /tmp/x',
    ],
    allow: ['rm -rf dist', 'rm src/old.ts', 'rm -rf ~/.claude/skills/other'],
  },
  'gate-cdk-deploy': {
    deny: [
      'npx cdk deploy --all',
      'cdk destroy',
      'pnpm exec cdk bootstrap',
      'cd infra && npx cdk destroy --force',
      'pnpm -C infra cdk deploy "**"',
    ],
    allow: ['npx cdk diff', 'cdk synth', 'pnpm --filter infra diff', 'pnpm --filter infra build', 'cdk ls'],
  },
  'gate-aws-write': {
    deny: [
      'aws s3 sync out s3://b',
      'aws s3 rm s3://b/x',
      'aws cloudfront create-invalidation --distribution-id x --paths "/*"',
      'aws --region us-east-1 ecs update-service --cluster c --service s --force-new-deployment',
      'aws codepipeline start-pipeline-execution --name p',
      'aws secretsmanager put-secret-value --secret-id x',
    ],
    allow: [
      'aws s3 ls',
      'aws ecs describe-services --cluster c',
      'aws sts get-caller-identity',
      'aws --region us-east-1 ecr describe-images --repository-name r',
      'aws codepipeline list-pipelines',
    ],
  },
  'gate-docker-push': {
    deny: ['docker push 123.dkr.ecr.us-east-1.amazonaws.com/api:latest', 'docker image push repo/img'],
    allow: ['docker pull node:24', 'docker build -t api .', 'docker images'],
  },
  'gate-vercel-deploy': {
    deny: [
      'vercel',
      'vercel --prod',
      'npx vercel deploy',
      'vercel env add SECRET production',
      'vercel promote url',
    ],
    allow: ['vercel ls', 'vercel whoami', 'vercel inspect url', 'echo vercel'],
  },
  'mcp-desktop-browser': {
    deny: [
      { tool: 'mcp__computer-use-linux__click', input: {} },
      { tool: 'mcp__claude-in-chrome__navigate', input: {} },
      { tool: 'mcp__remote-devices__Claude_Browser__open', input: {} },
      { tool: 'mcp__playwright-test__browser_snapshot', input: {} },
    ],
    allow: [{ tool: 'mcp__github__get_pull_request', input: {} }],
  },
  'mcp-write-verb': {
    deny: [
      { tool: 'mcp__claude_ai_Slack__slack_send_message', input: {} },
      { tool: 'mcp__github__merge_pull_request', input: {} },
      { tool: 'mcp__claude_ai_Figma__create_new_file', input: {} },
    ],
    allow: [
      { tool: 'mcp__claude_ai_Slack__slack_read_channel', input: {} },
      { tool: 'mcp__claude_ai_Slack__slack_send_message_draft', input: {} },
      { tool: 'mcp__github__list_issues', input: {} },
      { tool: 'mcp__weird__frobnicate', input: {} },
    ],
  },
};

describe('rules', () => {
  for (const [id, { deny, allow }] of Object.entries(CASES)) {
    describe(id, () => {
      for (const call of deny) {
        it(`denies ${JSON.stringify(call)}`, () => {
          const hit = run(call);
          assert.ok(hit, 'expected a denial');
          assert.equal(hit.rule, id);
        });
      }
      for (const call of allow) {
        it(`allows ${JSON.stringify(call)}`, () => assert.equal(run(call), null));
      }
    });
  }

  it('every rule has a deny case', () => {
    for (const id of ALL_RULE_IDS.filter((r) => r !== 'question-human-only')) {
      assert.ok(CASES[id]?.deny.length, `no deny case for ${id}`);
    }
  });

  it('every reason ends with the deny suffix', () => {
    for (const rule of RULES) assert.ok(denyReason(rule.what).endsWith(DENY_SUFFIX));
    for (const { deny } of Object.values(CASES)) {
      for (const call of deny) {
        const hit = run(call)!;
        assert.match(hit.reason, /^Blocked: /);
        assert.ok(hit.reason.endsWith(DENY_SUFFIX));
      }
    }
    assert.ok(DENY_SUFFIX.includes(`only ${OWNER} may make`));
  });
});

describe('--computer-use', () => {
  const on: PolicyContext = { ...ctx, computerUse: true };
  const desktop = [
    'mcp__computer-use-linux__click',
    'mcp__computer-use-linux__set_value',
    'mcp__computer-use-linux__run_batch',
    'mcp__computer-use-linux__move_window',
    'mcp__computer-use__computer_batch',
    'mcp__computer-use__write_clipboard',
    'mcp__claude-in-chrome__navigate',
    'mcp__remote-devices__Claude_Browser__open',
    'mcp__playwright-test__browser_snapshot',
  ];
  it('is off by default', () => {
    for (const tool of desktop) assert.equal(guardToolCall(tool, {}, CWD, ctx)?.rule, 'mcp-desktop-browser', tool);
  });
  it('allows desktop and browser control, actions included', () => {
    for (const tool of desktop) assert.equal(guardToolCall(tool, {}, CWD, on), null, tool);
  });
  it('leaves every other rule on', () => {
    assert.equal(guardToolCall('mcp__github__merge_pull_request', {}, CWD, on)?.rule, 'mcp-write-verb');
    assert.equal(guardToolCall('Bash', { command: 'git push origin main' }, CWD, on)?.rule, 'git-push-default');
    assert.equal(guardToolCall('Read', { file_path: '/repo/server/.env' }, CWD, on)?.rule, 'secret-env-file');
  });
});

describe('segments and quotes', () => {
  it('a git rule starts a segment after ; | && ( and $(', () => {
    for (const c of [
      'true; git stash',
      'ls | git stash',
      'true && git stash',
      '(git stash)',
      'x=$(git stash)',
      'FOO=1 git stash',
    ])
      assert.equal(run(c)?.rule, 'git-stash', c);
  });
  it('does not cross a separator', () => {
    assert.equal(run('git log && echo stash'), null);
    assert.equal(run('git status; echo --no-verify'), null);
  });
  it('skips quoted strings for flag rules', () => {
    assert.equal(run('git commit -m "fix --no-verify note"'), null);
    assert.equal(run("git commit -m 'mention git stash'"), null);
    assert.equal(run('echo "git push --force"'), null);
  });
  it('looks inside sh -c and eval', () => {
    assert.equal(run('bash -c "git stash"')?.rule, 'git-stash');
    assert.equal(run("eval 'git reset --hard'")?.rule, 'git-discard');
  });
  it('checks the command of BashOutput too', () => {
    assert.equal(guardToolCall('BashOutput', { command: 'git stash' }, CWD, ctx)?.rule, 'git-stash');
  });
  it('lets ordinary work through', () => {
    for (const c of [
      'pnpm --filter api test',
      'git status',
      'git add -A && git commit -m "feat: x"',
      'npx tsc --noEmit',
      'ls -la',
    ])
      assert.equal(run(c), null, c);
  });
});

describe('answerQuestions', () => {
  const q = (question: string, labels: string[], multiSelect = false) => ({
    question,
    header: 'H',
    multiSelect,
    options: labels.map((label) => ({ label, description: '' })),
  });

  it('picks the Recommended option, keyed by question text', () => {
    const r = answerQuestions({ questions: [q('Which layout?', ['Grid', 'List (Recommended)'])] });
    assert.equal(r.behavior, 'allow');
    if (r.behavior !== 'allow') return;
    assert.deepEqual(r.updatedInput.answers, { 'Which layout?': 'List (Recommended)' });
    assert.ok(Array.isArray(r.updatedInput.questions));
  });
  it('joins every Recommended option for multiSelect', () => {
    const r = answerQuestions({
      questions: [q('Which checks?', ['Lint (Recommended)', 'E2E', 'Types (Recommended)'], true)],
    });
    assert.equal(
      r.behavior === 'allow' && r.picks['Which checks?'],
      'Lint (Recommended), Types (Recommended)',
    );
  });
  it('falls back to the first option', () => {
    const r = answerQuestions({ questions: [q('Name?', ['alpha', 'beta'])] });
    assert.equal(r.behavior === 'allow' && r.picks['Name?'], 'alpha');
  });
  it('refuses human-only topics so they are asked in plain text', () => {
    for (const text of [
      'Should I merge the PR?',
      'Deploy to staging now?',
      'Which API key should I use?',
      'Refund the customer?',
      'Run cdk deploy for the infra?',
    ]) {
      const r = answerQuestions({ questions: [q(text, ['Yes (Recommended)', 'No'])] });
      assert.equal(r.behavior, 'deny', text);
      if (r.behavior === 'deny') assert.ok(r.message.endsWith(DENY_SUFFIX));
    }
  });
});
