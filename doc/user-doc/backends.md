# Turns on more than one backend

Some setups send part of their Claude Code turns somewhere other than the
account you log in with. One example is a company gateway reached through
`ANTHROPIC_BASE_URL` with its own API key. Such a backend may write all-zero
`usage` into the transcript, so its turns would add nothing to your cost
figures. In the transcript they look like any other turn.

claude-stats can tell these turns apart if you let Claude Code log which
backend each prompt went to. It then:

- stamps every turn with its backend: `default` (your login), a label you
  choose, or *not assessed*;
- keeps the measured cost of your login backend exactly as before;
- for every other backend, shows the number of turns and a **lower-bound
  estimate** of their cost. The estimate is never added to a total.

Most users have one backend and need none of this.

## 1. Log a mark on every prompt

Add a `UserPromptSubmit` hook that appends one line per prompt to
`~/.claude-stats/backend-marks.jsonl`.

Put the hook for your login backend in your global `~/.claude/settings.json`:

```json
{
  "hooks": {
    "UserPromptSubmit": [
      { "hooks": [ { "type": "command",
        "command": "jq -c '{session_id, cwd, timestamp: (now | todate), backend: \"default\"}' >> \"$HOME/.claude-stats/backend-marks.jsonl\" 2>/dev/null || true" } ] }
    ]
  }
}
```

The settings file you load for the other backend (for example with
`claude --settings ~/.claude/gateway.settings.json`) gets the same hook with
your label instead of `default`:

```json
"command": "jq -c '{session_id, cwd, timestamp: (now | todate), backend: \"gateway\"}' >> \"$HOME/.claude-stats/backend-marks.jsonl\" 2>/dev/null || true"
```

A label is 1–32 characters: lower-case letters, digits and `-`, starting with
a letter or digit. `default` is reserved for the login backend. When both
hooks fire for one prompt, which happens when the extra settings file is
layered on top of the global one, the non-default label wins.

The hook needs `jq`. `|| true` keeps a failing hook from blocking your prompt.
A turn whose hook failed is counted as *unmarked*.

## 2. Tell claude-stats the backend's rates (optional)

Edit `~/.claude-stats/config.json`:

```json
{
  "backends": {
    "gateway": {
      "currency": "USD",
      "modelAliases": { "gateway-fable": "claude-fable-5-2" },
      "rates": {
        "claude-fable-5-2": { "inputPerMillion": 8, "outputPerMillion": 40, "cacheReadPerMillion": 0.8, "cacheWritePerMillion": 10 }
      }
    }
  }
}
```

| Key | Meaning |
|---|---|
| `currency` | Three-letter code the backend bills in. Default `USD`. |
| `modelAliases` | Map a model id that only this backend uses to the id its rate is listed under. |
| `rates` | Per-million-token rates, in the same shape as [`pricing.rates`](commands.md#pricing). |

Without a configured rate, the estimate uses first-party list rates in USD and
is labelled `list-fallback`. A model with no rate anywhere is reported as
unpriced, with its id, and estimated at 0.

## 3. Collect

`claude-stats collect` reads new marks and stamps the sessions they belong to.
Turns collected before you added the hooks stay *not assessed*.

- `claude-stats repair backends [--dry-run]` re-reads the whole marks file and
  restamps every session that has marks or stamps. Use it after an upgrade,
  or if the stamps look wrong.
- `claude-stats backfill` re-parses your transcripts, which fills in the usage
  estimate for turns collected before this version.

## What you see

- **`report`** prints one line per non-login backend:
  `Backend  : gateway: 42 turns, estimated at least $3.10 (configured rates; not in the cost above)`.
- **`get_stats`** (MCP) and the dashboard summary carry `byBackend`. Each
  backend has `turns`, `responses` and `measuredCost`. Non-login backends also
  have an `estimate`, with the estimated cost in each currency, `rateBasis`
  and `unpricedModels`.
- **`status`** / **`get_status`** report the hooks' health: prompts recorded,
  turns per backend, unmarked turns, and responses that have zero usage, no
  request id and no stamp. A non-zero count of those usually means a backend
  whose hook is not logging. The line only appears once marks exist or such
  responses are found.

## How good is the estimate?

The estimate counts characters: your prompts and tool results since the
previous response as input, and the response's own text, thinking and
tool-call input as output. It assumes about 4 characters per token. It is a
**lower bound**:

- context resent with every request (the conversation so far, system prompt,
  tool definitions) is not counted;
- images count as 0;
- prompt caching on the backend is unknown.

Use it to see the scale of what happened, not to reconcile an invoice. If the
backend offers a usage or spend report, that is the authoritative figure.

## Privacy

Each line of the marks file holds:

- the session id;
- the working directory;
- a timestamp to the second;
- the label.

The file and the stamps stay on your machine. claude-stats does not read or
store the working directory. Backend stamps and estimates are not yet carried
by [backup and sync](backup-and-sync.md) or [team sync](team-sync.md). Another
device sees those turns as *not assessed*.
