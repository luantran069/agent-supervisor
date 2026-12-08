---
name: agent-supervisor
description: Run a Claude Code task unattended, with this supervisor standing in for the human. It approves routine steps, answers the session's questions, blocks secrets, merges, deploys and other human-only steps, and hands those decisions back. Use only when the user invokes /agent-supervisor.
disable-model-invocation: true
context: fork
argument-hint: "<task> [--cwd <dir>] [--model <id>] [--max-turns <n>] [--resume <id>] [--computer-use]"
---

This skill runs as its own subagent (`context: fork`): it does not see the
conversation that started it, only the arguments below, and its final message
is what goes back to that conversation.

The runner lives in this skill's folder: `~/.claude/skills/agent-supervisor`
(`src/run.ts`, policy rules in `src/policy.ts`, decision logs in `logs/YYYY-MM-DD.jsonl`).
Run it from this folder only: do not copy it into the repo you are working on.
README.md in this folder has the full option list and the blocked list.

1. Take the task and options from: $ARGUMENTS
2. If there is no `--cwd`, pass the current working directory as `--cwd`.
   The policy treats the git toplevel of `--cwd` as the repo root.
   Pass `--computer-use` only when the user's arguments include it.
3. Put a long or multi-line task in a file in the scratchpad and pass it with `--prompt-file`.
4. Start it with an ordinary (foreground) Bash call. It detaches and prints a run id at once:
   `cd ~/.claude/skills/agent-supervisor && npm run --silent bg -- start --cwd <dir> [options] "<task>"`
   (If `node_modules` is missing, run `npm ci` there first.)
   Do not use `run_in_background` for this or the next step.
5. Wait for it with foreground Bash calls, each with a 600000 ms timeout:
   `cd ~/.claude/skills/agent-supervisor && npm run --silent bg -- wait <run id>`
   Each call waits up to nine minutes. While it prints "still running", call it again.
   Do not end your turn or report while the run is still going.
6. When it prints "exited with code", make your final message the report: the exit code, a short summary of what the session did,
   the session id (for `--resume`), the cost from the `[supervisor] result` line,
   and the session's full "Decisions needed" list, word for word.
   Do not decide any of those items for the user.
