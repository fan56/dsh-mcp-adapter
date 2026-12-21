### Found it useful? [Give it a Star on GitHub](https://github.com/fan56/dsh-mcp-adapter/stargazers) · Follow the author on [Xiaohongshu](https://xhslink.cn/o/Qf1iWPJZiM)

![Example feature preview](preview.svg)

A token-efficient MCP adapter for DeepSeek Harness (dsh): every `mcp__*` tool schema is folded out of the assembled prompt and two constant meta-tools take its place, so standing prompt cost stays O(1) no matter how many servers or tools you run.

## Highlights

- **Standing cost O(1).** `mcp_list` (compact catalog; expand one schema on demand, filter by server, `query` for a ranked shortlist) and `mcp_call` (dispatch `{ tool, arguments }` through the pipeline) replace every per-tool schema. Constant tool list, friendlier to KV-prefix caching.
- **Keep your favorites native.** `keep` patterns (`*` wildcard) leave high-frequency tools with first-class schemas.
- **Gate a whole server.** `/mcp disable <id>` folds a server out of prompt, catalog and dispatch; `/mcp enable <id>` restores it under the same stable id. Ids (1..99) persist across restarts and are never recycled.
- **Fail-open everywhere.** Meta-tools missing → official full passthrough, never undiscoverable tools; an unreachable decision backend just degrades to the lexical behavior.
- **Images stay attachments.** Image-bearing `mcp_call` results project to durable attachment references, not base64 in your context.
- **Tune without restarting.** All twelve config keys are volatile — edit them on the plugin's settings page and the next use picks them up.
- **Optional decision layer, off by default.** With `jevEnabled: false` the plugin makes no outbound decision call anywhere. Local usage counters always run; keep suggestions arrive every 20 calls, read-only via `/mcp suggest`. Every outbound body passes a built-in secret gate (JWT, provider keys, GitHub/Slack/AWS tokens, PEM blocks) before leaving the process.
- **Connection layer untouched.** Transports, reconnect and re-sync stay upstream; tools stay registered, so TUI rendering and `tools.restrict()` keep working.

## Install

Keep your `@deepseek-ai/dsh-mcp-client` lines, then add this plugin next to them (the adapter ships its own bundle patch):

```bash
dsh plugin --profile <name> add @aiwayds/dsh-mcp-adapter
```

Or directly from git:

```bash
dsh plugin --profile <name> add github:fan56/dsh-mcp-adapter
```

Zero config needed — defaults fold every `mcp__*` tool immediately.

## Turn it on

| Step | What to do |
|---|---|
| Verify | Run `/mcp` — the footer reports `folding ACTIVE — folded N, kept M · ~X chars of schema out of prompt` |
| High-frequency tools | Add `keep` patterns in the settings page or the `config:` block |
| Silence a server | `/mcp disable <id>`, restore later with `/mcp enable <id>` |

The full `/mcp` command reference, the complete config table, the System One decision layer (usage counters, keep suggestions, secret gate, laya comparison) and known boundaries live in the GitHub docs: [configuration.md](https://github.com/fan56/dsh-mcp-adapter/blob/main/docs/configuration.md).
