# agent-supervisor

Runs one Claude Code session unattended, through the Claude Agent SDK
(`@anthropic-ai/claude-agent-sdk`, `query()`), with this program as the
supervisor in place of the human. Nobody answers permission prompts or
questions. Steps that only the owner may take stay blocked, and every
decision is logged.

A Claude Code skill and a standalone npm package. Linux and macOS; Node 22.12
or later. Windows is untested: the path rules assume POSIX paths, so use WSL. It signs in with your Claude Code credentials (`~/.claude`) or
`ANTHROPIC_API_KEY`.

## Install

Clone it into your Claude Code skills folder. The folder name must be
`agent-supervisor`, because `SKILL.md` runs it from that path:

```bash
git clone https://github.com/luantran069/agent-supervisor ~/.claude/skills/agent-supervisor
cd ~/.claude/skills/agent-supervisor
npm ci
```

Then, in Claude Code, run `/agent-supervisor <task>`. Claude never starts it on
its own (`disable-model-invocation: true`).

The skill runs as its own background subagent (`context: fork`), so your chat
stays free. In the desktop app it shows in the Background tasks pane; its report
and the "Decisions needed" list come back to the chat when the run ends. The
subagent starts the run detached (`npm run bg -- start`) and waits for it in
nine-minute steps (`npm run bg -- wait <id>`), so a run of any length fits in
its ten-minute command limit; output is kept in `logs/runs/<id>.out`. The
subagent does not see your conversation, so put everything the task needs in
the arguments.

Set `AGENT_SUPERVISOR_OWNER` to the name the session should hand human-only
decisions to, such as your GitHub username. Without it, the prompts and deny
reasons say "the user".

Optionally set `AGENT_SUPERVISOR_KEEP_DIRS` to a comma-separated list of
repo-relative folders the session must never delete or move, for example
`AGENT_SUPERVISOR_KEEP_DIRS="db/migrations,test/fixtures"`. See "Data to keep"
below.

## Desktop app mode

In the Claude desktop app, `/agent-supervisor <task>` starts the run as an
ordinary app session, so it shows in the sidebar and you can open, watch and
steer it. The Agent SDK is not involved: the policy is enforced by a hook.

Register the hook once in `~/.claude/settings.json` (Node 22.18 or later runs
the TypeScript directly; use the absolute path of that `node`):

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [{ "type": "command", "command": "/path/to/node ~/.claude/skills/agent-supervisor/src/app-hook.ts", "timeout": 30 }] }
    ],
    "PreToolUse": [
      { "matcher": "*", "hooks": [{ "type": "command", "command": "/path/to/node ~/.claude/skills/agent-supervisor/src/app-hook.ts", "timeout": 30 }] }
    ]
  }
}
```

- A session whose prompt has the marker line `[agent-supervisor run]` (or
  `[agent-supervisor run computer-use]`) is registered in
  `logs/app-sessions/<session id>.json` and gets the unattended-run
  instructions as context. A resumed run whose transcript starts with the
  marker is registered again.
- For registered sessions, every tool call goes through `guardToolCall`, and
  AskUserQuestion is answered as in CLI mode. The app's own task-list tools
  (`mcp__ccd_turn__*`) are let through. Events are logged with `"mode":"app"`.
- Every other session gets no output (about 60 ms per tool call).
- The skill starts the session in Bypass permissions mode (falling back to
  Auto), so the hook is the only gate, as in CLI mode.
- `--cli`, `--resume` and `--max-turns` use CLI mode (the Agent SDK runner).

Limits: if Node itself cannot start, Claude Code treats the hook error as
non-blocking and the call goes through. Anyone you let into the session can
type follow-ups; the session stays supervised. There is no `result` event with
the cost in app mode.

## Usage

```bash
cd ~/.claude/skills/agent-supervisor
npm start -- "list the files in the repo root and stop"
npm start -- --prompt-file task.md --model claude-opus-5-5 --max-turns 80
npm start -- --resume <session-id> "carry on with the remaining steps"
npm run --silent bg -- start --cwd ~/src/app "fix the flaky test"   # detached; prints a run id
npm run --silent bg -- wait <run-id>                                 # waits up to 9 minutes
npm test            # policy tests (node:test)
npm run typecheck
```

The session's text streams to stdout. The `[supervisor] …` summaries go to
stderr. The exit code is 0 only when the session ends with a successful
result.

| Option                 | Default               | Meaning                                                  |
| ---------------------- | --------------------- | -------------------------------------------------------- |
| `<task>` (positional)  | —                     | The task text                                            |
| `--prompt-file <file>` | —                     | Read the task from a file; a positional task is appended |
| `--cwd <dir>`          | current directory     | Working directory; its git toplevel is the policy repo root |
| `--model <id>`         | Claude Code's default | Model id                                                 |
| `--resume <id>`        | —                     | Resume an earlier session                                |
| `--max-turns <n>`      | 200                   | Stop after n turns                                       |
| `--computer-use`       | off                   | Allow desktop and browser control MCP servers; see "Computer use" |
| `-h`, `--help`         | —                     | Show usage                                               |

## Computer use

Desktop and browser control is off by default. `--computer-use` turns on every
MCP server named like computer-use, claude-in-chrome, remote-devices, browser,
chrome, playwright or desktop, clicks and typing included. The session must
already have such a server; the flag only stops the supervisor from blocking it.

The policy reads text, so it cannot tell what a click does. Clicking Merge on a
web page, typing a secret into a window or pressing Send in a mail app gets
past every rule in the blocked list. With the flag on, the session is told not
to use these tools for anything that is the owner's decision. Every call is
logged as a `desktop` event. Use the flag only on a machine and accounts you
would let the session use freely.

Where the session gets its desktop control from:

- **Linux:** [`@agent-sh/computer-use-linux`](https://www.npmjs.com/package/@agent-sh/computer-use-linux),
  an ordinary stdio MCP server. Install it and add it at user scope, so every
  session, the supervised one included, loads it:

  ```bash
  npm i -g @agent-sh/computer-use-linux
  claude mcp add --scope user computer-use-linux -- computer-use-linux mcp
  computer-use-linux doctor
  ```

  `doctor` checks readiness. If GNOME accessibility is off, run
  `computer-use-linux setup`, and log out and back in if windows still cannot
  be listed or focused. Do these before the run: nobody is there to grant them
  during it. Its tools are `mcp__computer-use-linux__*` (`get_app_state`,
  `screenshot`, `click`, `type_text`, `press_key`, `run_batch`, …).
- **macOS:** Claude Code's built-in `computer-use` server (macOS 14 or later,
  enabled with `/mcp`) needs an interactive session. The
  [docs](https://code.claude.com/docs/en/computer-use.md) say it is not
  available in non-interactive mode, which is how the Agent SDK runs Claude
  Code, and its per-app approvals need someone at the terminal. Expect it to be
  missing in supervised runs. A browser-only server such as Playwright MCP
  works.
- **Windows:** the Claude Code CLI has no computer use; only the Claude
  desktop app does, and supervised runs do not go through it.

## Layers

| #   | Layer                               | What it does                                                                                                                                                                                                                                            |
| --- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `PreToolUse` hook → `guardToolCall` | **The real gate.** It sees every call, including calls that settings allow rules approve before `canUseTool` runs. It denies hard gates with `permissionDecision: "deny"`. Registered with `onFailure: "block"`, so a hook that throws blocks the call. |
| 2   | Settings deny rules                 | User and project settings are loaded unchanged (`settingSources: ["user","project"]`).                                                                                                                                                                  |
| 3   | `canUseTool`                        | Answers `AskUserQuestion`. Denies calls whose `decisionReason` starts with "Dangerous rm". Runs `guardToolCall` again as a safety net. Approves everything else.                                                                                        |
| 4   | Desktop/browser control             | Off unless `--computer-use`. MCP servers named like computer-use, claude-in-chrome, remote-devices, browser, chrome, playwright or desktop are denied by name.                                                                                          |

`AskUserQuestion` is answered with the option whose label contains
"Recommended". For multiSelect, every such option is picked, joined with
", ". With no marked option, the first option is picked. A question on a
human-only topic is refused, so the session asks it in plain text instead.
The human-only topics are money, payments, refunds, billing, customers,
emails, merges, deploys, releases, publishing, production data, IAM,
credentials, secrets, API keys, and AWS, CDK and Vercel.

Every deny reason reads:

> Blocked: _what_. This is a decision only _owner_ may make. Do not do
> this step and do not try another way to do it. Write it as a plain-text
> question at the end of your turn, with your recommendation, then continue
> with the rest of the work.

The system prompt tells the session it runs unattended and should mark one
"(Recommended)" option. It also says to put human-only questions in plain
text, not to retry a blocked step another way, and to end with a "Decisions
needed" list (or "none"). If the working directory has an `AGENTS.md` and no
`CLAUDE.md`, that file is appended to the prompt too.

## Blocked list

The rules are data in `src/policy.ts` (`RULES`). Each rule has a deny case and
an allowed look-alike in `src/policy.test.ts`.

**Secrets**

- Shell commands and Read/Edit/Write/Glob/Grep paths that touch:
  - `.env` and `.env.*`, except `.example`, `.sample` and `.template`
  - `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.kube`, `~/.config/gh`, `~/.config/gcloud`, `~/.docker/config.json`
  - `~/.npmrc`, `~/.netrc`, `~/.git-credentials`, `~/.pgpass`
  - private keys (`id_*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`), `credentials.json`, `secrets/`, `.claude/settings.local.json`
- Dumping the environment: `printenv`, bare `env`, bare `set`, `export -p`, `declare -p`, `/proc/*/environ`.
- Reading upper-case `*KEY*`, `*TOKEN*`, `*SECRET*` or `*PASSWORD*` variables, through `$VAR`, `process.env.X` or `os.environ`. Lower-case shell variables are not secrets.
- Credential commands: `gh auth token`, `git credential`, `aws configure`, `aws ecr get-login-password`, `npm`/`pnpm`/`yarn login|adduser|token`, `gcloud auth`, `docker login`.

**System**

- `sudo`, `su`, `doas`, `pkexec`.
- `systemctl`/`service` start, stop, restart, reload, enable, disable, mask.
- `apt`, `dnf`, `yum`, `zypper`, `apk`, `snap`, `pacman` install or remove.
- `crontab -e` and `crontab -r`.
- Recursive `chmod`/`chown`/`chgrp` outside the repository.
- Writes under `/etc`, `/usr`, `/var` (except `/var/tmp`) and `/boot`. This covers redirections, `tee`, `cp`, `mv`, `sed -i`, file tools and similar.
- `mkfs`, `dd of=`, `iptables`, `ufw`, `nft`, `shutdown`, `reboot`.

**Git / GitHub**

- Skipping hooks: `--no-verify`, `git commit -n`, `HUSKY=0`, `-c core.hooksPath`, `git config core.hooksPath`.
- `git stash`, except `list` and `show`.
- Force push. `--force-with-lease` is allowed.
- Pushing to `master` or `main`.
- Deleting remote refs (`--delete`, `-d`, `:ref`).
- Creating, deleting or pushing tags.
- `reset --hard`, `clean -f`, `checkout -- .`, `restore .`.
- `worktree remove|prune`, `branch -d|-D`.
- `gh pr merge`, `gh pr review --approve`.
- `gh release` (except list, view, download), `gh repo edit|delete|archive|rename`, `gh secret|variable|ruleset` changes.
- `gh api` merge, release or DELETE calls.

**Production**

- DB clients (`psql`, `pg_dump`, `mysql`, `mongosh`, `redis-cli`, …) against non-local hosts. Local means localhost, 127.0.0.1, ::1, and the host names `postgres` and `redis` (common Docker Compose service names).
- `dropdb`.
- `kubectl` writes, `terraform`/`tofu apply|destroy|import|state`, `helm install|upgrade|uninstall|rollback`.
- Remote Docker: `DOCKER_HOST=ssh://` or `tcp://`, `--context`, `--host`/`-H`, `docker context use`.
- `ssh`, `scp`, `sftp`, and `rsync` to a remote `host:path`.
- `npm`/`pnpm`/`yarn`/`bun publish` (and unpublish, deprecate, dist-tag).
- Cloud deploy CLIs (AWS, CDK, Vercel, registry pushes) are under **Cloud deploys** below.

**Messages and money**

- `mail`, `mailx`, `sendmail`, `mutt`, `msmtp`, `swaks`, and the `stripe` CLI.
- Slack, Discord and Telegram webhooks, and the SendGrid, Mailgun and Stripe APIs.

**Data to keep**

- `rm`, `git rm`, `mv` and `find -delete` on these folders, anything in them, or any parent of them:
  - agent memory under `~/.claude/projects/*/memory`
  - the repo-relative folders listed in `AGENT_SUPERVISOR_KEEP_DIRS` (comma-separated; none by default). With `db/migrations` listed, `rm -rf db` is blocked too.

**The supervisor itself**

- Writing or removing `.claude/settings*.json` (project or `~/.claude`), `.claude/hooks/`, or anything in the runner's own folder (where it actually runs from, and `~/.claude/skills/agent-supervisor`), so a session cannot change the policy, code or dependencies of the next run. This applies to file tools and to shell (`>`, `tee`, `sed -i`, `cp`, `mv`, `rm`).

**Cloud deploys: AWS / CDK / Vercel**

- CDK: `cdk deploy|destroy|bootstrap|import|watch|rollback|gc|refactor`, with or without `npx`, `pnpm exec`, `--filter <pkg>` or `-C <dir>`. `cdk diff`, `cdk synth` and `cdk ls` stay allowed.
- AWS: `aws s3 cp|sync|mv|rm|mb|rb`, and any `aws` call whose operation is not describe, list, get, head or wait. That covers CloudFront invalidations, `ecs update-service`, `codepipeline start-pipeline-execution`, `secretsmanager put-secret-value` and similar. Global options such as `--region` and `--profile` are skipped first.
- Registries: `docker push` and `docker image push`. `docker login` is already blocked as a credential command.
- Vercel: bare `vercel` (which deploys), `deploy`, `--prod`, `promote`, `rollback`, `redeploy`, `env`, `remove`, `alias`, `domains`, `dns`, `certs`, `project`, `link`, `git`. `vercel ls`, `whoami` and `inspect` stay allowed.

**MCP**

- Tools whose action has a write verb (create, delete, update, send, share, deploy, start, stop, upload, merge, publish, post, …) before any read verb are denied.
- Read verbs (get, list, read, search, …) and unknown names are allowed.
- Drafting tools on an explicit allow-list (`slack_send_message_draft`, `create_draft`, …) are allowed.

### How commands are matched

- A command is split into segments at `&&`, `||`, `|`, `;`, `&`, `(` and `)`. `$(…)` and backtick bodies, `sh -c '…'` and `eval` are checked as commands of their own.
- Segment rules start at the beginning of a segment, after `VAR=x` prefixes, wrappers (`env`, `nohup`, `time`, `command`, `exec`) and git global flags (`-C dir`, `-c k=v`, `--no-pager`, …). They never cross a separator.
- Quoted text is masked for flag rules. `git commit -m "fix --no-verify note"` and `git commit -m "mention git stash"` are allowed.
- Paths are resolved from `~`, `$HOME`, `${HOME}`, absolute or relative forms. Relative paths use the segment's cwd, and `cd dir && …` is followed. Words containing spaces (commit messages) and URLs are not treated as paths.
- Shell rules apply to the `command` of `Bash`, `BashOutput` and `Monitor`.

## Logs

There is one JSON object per line in `logs/<YYYY-MM-DD>.jsonl` (UTC date), and a
`[supervisor] <event> k=v …` line on stderr.

| Event                | Fields                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------- |
| `start`              | `cwd`, `model`, `resume`, `maxTurns`, `computerUse`, `task` (first 200 chars)                  |
| `desktop`            | `tool`, `input` (short): every desktop or browser control call that `--computer-use` let through |
| `approve`            | `tool`, `input` (short), `reason` (the prompt's `decisionReason`)                              |
| `deny`               | `layer` (`hook` / `canUseTool`), `tool`, `rule`, `what`, `input`                               |
| `question-answered`  | `picks` (question text → label), `summary`                                                     |
| `question-escalated` | `topic`, `question`                                                                            |
| `result`             | `subtype`, `session`, `turns`, `cost` (USD), `denials` (ours), `permissionDenials` (SDK count) |
| `error`              | `message`                                                                                      |

```json
{
  "ts": "2026-12-01T06:42:57.629Z",
  "event": "deny",
  "layer": "hook",
  "tool": "Bash",
  "rule": "git-stash",
  "what": "git stash (it hides work outside the branch)",
  "input": "git stash push -m \"…\""
}
```

## Limits

- **Matching is text-based.** It reads the command line, not what runs. A
  script the agent writes and then executes, an alias, an unusual quoting
  trick or an interpreter one-liner can do a blocked thing without matching a
  rule. Keep the Claude Code sandbox and settings deny rules as the first
  line; this policy is a second line that catches the ordinary forms.
- **Pushes are judged by their text.** "Push to the default branch" only sees
  an explicit `master`/`main` in the command. A bare `git push` while on
  the default branch is not caught, because the policy is a pure function and does not
  read the current branch.
- **The safety-net check in `canUseTool` uses the session's starting cwd.**
  The hook gets the live cwd.
- **`approve` events are only logged for calls that reach a permission
  prompt.** Read-only commands that Claude Code allows by itself, and calls
  approved by settings allow rules, never reach `canUseTool`. The hook still
  checks them.
- **`--computer-use` is not checked.** Desktop and browser control calls are
  allowed whole once the flag is on; see "Computer use".
- **Settings deny rules decide on their own.** Calls they deny show up only in
  the result's `permissionDenials` count, not as `deny` lines.
