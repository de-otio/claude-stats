# Human time

`claude-stats human-time` estimates **your own minutes** per day and repo from
the messages you sent to Claude Code. Prompt counts and active time cannot give
this: they include subagents and time when Claude works alone.

```sh
claude-stats human-time --since 2026-03-02 --until 2026-03-08 --owner acme --json
```

| Option | Meaning |
|---|---|
| `--since`, `--until` | First and last day, `YYYY-MM-DD`, both inclusive. Required |
| `--cap-minutes` | Most minutes one message can get (default 10) |
| `--tz` | IANA time zone that decides a message's day (default: the system's) |
| `--owner` | Name only repos of this GitHub owner. Repeatable. All other repos appear as one sum in `excluded` |
| `--import` | Event file of another computer. Repeatable |
| `--labels` | File that labels folders inside a repo, see [below](#folder-labels) |
| `--json` | Required: JSON is the only output |

It reads the transcripts on disk, which Claude Code deletes after a time
(`cleanupPeriodDays`, 30 days by default). `coverage.firstMessageAt` shows how
far back they go.

## The rule: `human-gap-v1`

1. Take every message a person sent, including one sent while Claude was
   working. Claude Code marks these with `origin.kind: "human"`. Subagent
   prompts, notifications, messages from other sessions, summaries and tool
   results do not count. A message repeated by a resume or fork counts once.
2. Put the messages of all sessions and computers in one sequence. Each gets the
   time since the previous one, at most the cap. The first gets the cap. So
   parallel sessions never count a minute twice.
3. The time goes to the repos whose files were changed in that turn, in equal
   parts (per repo and [label](#folder-labels)). The turn runs to the next
   message in the same session and includes subagents. If no repo's file changed, it goes to the repo of the message's
   folder, otherwise to `unassigned`. Which label it gets in that repo follows
   the session, see [below](#folder-labels).
4. The day is the message's date in `--tz`.

A repo is `owner/name` from the `origin` remote, or `host/path` if the host is
not GitHub. Worktrees count as their repo.

Known errors: too low when you read or think for longer than the cap, or work
outside Claude Code; too high for a short answer after a long break; the wrong
repo when you direct work on one repo from another and no file changes.

## Folder labels

One repo can hold work for several projects. A label file splits it:

```json
{
  "schema": 1,
  "labels": [
    { "repo": "acme/notes", "path": "topics/widget", "label": "widget" }
  ]
}
```

- `path` is a folder relative to the top of the repo. It matches whole folder
  names, so `topics/widget` does not cover `topics/widget-old`. The longest match
  wins. Worktrees match like the main checkout.
- Labels apply to changed files. The rest of the repo stays in a row without
  `label`.
- A message without file changes, such as a question, follows its session: it
  gets the labels of the nearest earlier turn in the session that changed files,
  or else of the nearest later one. Only that turn's changes in the repo of the
  message's folder count, so this never moves time to another repo. Without such
  a turn, the message's folder decides the label.
- A turn is shared equally between its repo and label pairs. Labels never change
  the overall total, but in a turn that changed several repos, a repo with two
  labels gets two parts. That can also move time to or from `excluded`.
- The command refuses a file with a repeated repo and path, or with a path that
  is absolute or contains `.` or `..`.
- Labels are applied when the transcripts are read, so you can change the file
  and run again for as long as the transcripts exist. Events that are left only
  in an export keep the labels they were exported with.

## Reading the output

- `messages` counts a message once, for the first named repo (and label) by name. A row can
  therefore have minutes and `0` messages.
- `messagesByBasis` says what decided: `files` changed in the turn, the `session`,
  or the `folder`. When the session gives the same answer as the folder, it is
  counted as `folder`.
- `sensitivity` is the total of `rows` and `unassigned` under caps of 5 and 15
  minutes. It leaves out `excluded`.
- Minutes are rounded to three decimals.
- `coverage.unclassifiedMessages`: messages in the range that got no time because
  Claude Code did not record who sent them: slash commands, `!` commands,
  `claude -p` prompts, and everything from versions that did not record it.
- `coverage.lostFolderMessages`: messages in the range that involved a folder
  that is deleted and whose repo was never recorded. Their time may be in the
  wrong place. `collect` and `human-time` record the repo of every checkout they
  see, so run either one before you delete a worktree.
- `coverage.computers`: how current each computer's events are, and in
  `labelsHashes` which label files are behind its messages in the range (`null`:
  none). The command warns on stderr when they are not all the same.

## Several computers

Running the command on each computer and adding the results counts parallel time
twice. Instead, export the events on one and import them on the other:

```sh
# on the second computer
claude-stats human-time-events --owner acme > laptop-events.json

# on the first, after you copied the file there
claude-stats human-time --since 2026-03-02 --until 2026-03-08 --owner acme --json \
  --import laptop-events.json
```

Use the same `--labels` file for both commands: paths are not exported, so labels
cannot be added after the export.

claude-stats does not move the file. It holds, per message, a random id, the
time, the repos and labels, what decided them (`files`, `session` or `folder`),
and whether a folder was lost, plus a random id for the computer and a hash of
the label file. It holds no text, paths or
session titles. Repos of owners you did not name are only counted.

Importing several exports of one computer is fine, and old ones keep messages
whose transcripts are gone. The clocks of the computers have to agree.
