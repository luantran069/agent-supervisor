---
name: agent-supervisor
description: Run a Claude Code task unattended, with this supervisor standing in for the human. It approves routine steps, answers the session's questions, blocks secrets, merges, deploys and other human-only steps, and hands those decisions back. Use only when the user invokes /agent-supervisor.
disable-model-invocation: true
argument-hint: "<task> [--cwd <dir>] [--model <id>] [--computer-use] [--cli] [--max-turns <n>] [--resume <id>]"
---

The runner lives in this skill's folder: `~/.claude/skills/agent-supervisor`.
README.md there has the full option list and the blocked list. Do not copy it
into the repo you are working on.

Take the task and options from: $ARGUMENTS

Pick the mode:

- **App mode** when this conversation runs in the Claude desktop app (the
  `mcp__ccd_session__start_session` tool is available or listed as deferred)
  and the arguments have none of `--cli`, `--resume` or `--max-turns`.
- **CLI mode** otherwise.

## App mode: a session in the sidebar

The run is an ordinary app session, so it shows in the sidebar and the user can
open and steer it. The policy is enforced by the hook `src/app-hook.ts`
(registered in `~/.claude/settings.json`), which supervises any session whose
first prompt carries the marker line.

1. If `start_session` is only deferred, load it first with ToolSearch
   `select:mcp__ccd_session__start_session`.
2. The task is the arguments without the options. With `--prompt-file`, read
   that file and put its text first.
3. Build the prompt: the marker line, a blank line, then the task. The marker
   line is exactly `[agent-supervisor run]`, or
   `[agent-supervisor run computer-use]` when the arguments include
   `--computer-use`.
4. Call `mcp__ccd_session__start_session` with:
   - `initiation`: `"user_asked"`, `context`: `"fresh"`, `use_worktree`: `false`
   - `title`: a short title for the task (under 60 characters)
   - `prompt`: the prompt from step 3
   - `background`: "Unattended run started by /agent-supervisor. A supervisor hook approves routine steps, answers questions with the (Recommended) option and blocks human-only steps; the owner reads the result and the Decisions needed list afterwards."
   - `cwd`: the `--cwd` folder, only when it was given
   - `model`: only when `--model` was given
   - `permission_mode`: `"bypassPermissions"`. If that is refused, call again
     with `"auto"`; if that is refused too, leave it out.
   - `wake_when_done`: `true`
5. Give this session a readable title too: the app names it after its first
   message, the raw `/agent-supervisor …` command. Check its title with
   `mcp__ccd_session_mgmt__get_session` (`session_id`: `"self"`). Only if it
   still starts with `/agent-supervisor`, call
   `mcp__ccd_session_mgmt__set_session_title` with `session_id` `"self"` and
   `Supervisor: <the title from step 4>`. Load either tool with ToolSearch if
   it is deferred. If the rename is refused, leave the title as it is.
6. Reply in one or two lines with a link to the new session
   (`[title](#<session id>)`). Do not wait for it in this turn.
7. When the app wakes you because that session ended its turn, read its last
   message (`mcp__ccd_session_mgmt__list_events` if the note is cut off) and
   report: a short summary of what it did and its full "Decisions needed" list,
   word for word. Do not decide any of those items for the user.

## CLI mode: an Agent SDK run

Use the Agent tool (`general-purpose`, in the background) and give it these
steps with the arguments filled in. It reports when the run ends.

1. If there is no `--cwd`, pass the current working directory as `--cwd`.
   Pass `--computer-use` only when the user's arguments include it.
   Drop `--cli`.
2. Put a long or multi-line task in a file in the scratchpad and pass it with `--prompt-file`.
3. Start it with an ordinary (foreground) Bash call. It detaches and prints a run id at once:
   `cd ~/.claude/skills/agent-supervisor && npm run --silent bg -- start --cwd <dir> [options] "<task>"`
   (If `node_modules` is missing, run `npm ci` there first.)
   Do not use `run_in_background` for this or the next step.
4. Wait for it with foreground Bash calls, each with a 600000 ms timeout:
   `cd ~/.claude/skills/agent-supervisor && npm run --silent bg -- wait <run id>`
   Each call waits up to nine minutes. While it prints "still running", call it again.
5. When it prints "exited with code", the final message is the report: the exit code, a short summary of what the session did,
   the session id (for `claude --resume`), the cost from the `[supervisor] result` line,
   and the session's full "Decisions needed" list, word for word.
   Do not decide any of those items for the user.

Relay that report to the user.
