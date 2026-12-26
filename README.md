<div align="center">
  <img src="icon.svg" width="72" height="72" alt="dsh-mcp-adapter icon">

  # dsh-mcp-adapter

  **Token-efficient MCP adapter for [DeepSeek Harness (dsh)](https://github.com/deepseek-ai/deepseek-harness) — folds every `mcp__*` tool schema out of the prompt and replaces it with two constant meta-tools, so standing cost stays O(1) no matter how many servers you run.**

  [![npm version](https://img.shields.io/npm/v/@aiwayds/dsh-mcp-adapter.svg?label=npm)](https://www.npmjs.com/package/@aiwayds/dsh-mcp-adapter)
  [![requires dsh](https://img.shields.io/badge/dsh%20peer-%3E%3D0.3.0--rc.1-2A7BFF.svg)](https://github.com/deepseek-ai/deepseek-harness)

  [English](README.md) | [简体中文](README.zh.md)
</div>

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-mcp-adapter/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

## Why

The official `@deepseek-ai/dsh-mcp-client` registers every discovered MCP tool natively (`mcp__<server>__<tool>`), and **every request pays the full JSON Schema of every tool** — thousands of tokens per message with a few servers and dozens of tools, whether or not the model ever calls them.

## What you get

- **Standing prompt cost O(1).** Every matching tool schema is folded out of the assembled prompt; two constant meta-tools take its place. The fold happens per prompt assembly, so server re-syncs and restarts don't churn your tool list — and a constant list is friendlier to KV-prefix caching.
- **`mcp_list` — discover on demand.** A compact catalog (tool names + truncated descriptions, no schemas). Expand one tool's full schema with `tool`, filter by `server`, pass `query` for a relevance-ranked shortlist, `verbose` for everything.
- **`mcp_call` — dispatch through the pipeline.** Runs `{ tool, arguments }` against the still-registered definition. Image-bearing results still project to durable attachment references — not base64 in your context.
- **Keep your favorites native.** `keep` patterns (`*` wildcard) leave high-frequency tools with first-class schemas, pi-mcp-adapter's "direct mode".
- **Gate a whole server with one tap.** `/mcp disable <id>` folds a server out of every prompt, the catalog and dispatch (keep and whitelist exemptions included); `/mcp enable <id>` restores it under the same stable id. Ids persist across restarts and are never recycled.
- **Fail-open everywhere.** Meta-tools missing → official full passthrough, never undiscoverable tools. Everything degrades, nothing breaks.
- **No restart to tune.** All twelve config keys are declared volatile: edit them on the plugin's settings page (entry `dsh-mcp-adapter`) and the next use picks them up.
- **Optional decision layer, off by default.** The System One (`jev*`) keys add local usage counters, keep suggestions and smarter search — with `jevEnabled: false` the plugin makes no outbound decision call at all. Every outbound body passes a built-in secret gate (JWT, provider keys, GitHub/Slack/AWS tokens, PEM blocks) before anything leaves the process.
- **Connection layer untouched.** Transports, reconnect and re-sync stay upstream (`dsh-mcp-client`); tools stay registered in `ctx.tools`, so TUI rendering and `tools.restrict()` keep working.

## Install

Keep (or add) your `@deepseek-ai/dsh-mcp-client` lines in `cordis.patch.yml`, then add this plugin next to them — the adapter ships its own bundle patch and mounts under the stable id `dsh-mcp-adapter`:

```yaml
- insert:
    - id: dsh-mcp-adapter
      name: '@aiwayds/dsh-mcp-adapter'
      config: {}
```

**From npm**

```bash
dsh plugin --profile <name> add @aiwayds/dsh-mcp-adapter
```

**From git**

```bash
dsh plugin --profile <name> add github:fan56/dsh-mcp-adapter
```

Zero config needed — defaults fold every `mcp__*` tool immediately.

## Turn it on

| Step | What to do |
|---|---|
| Install | The command above; the bundle patch mounts the adapter next to your `dsh-mcp-client` lines |
| Verify | Run `/mcp` — the footer reports `folding ACTIVE — folded N, kept M · ~X chars of schema out of prompt` |
| High-frequency tools | Add `keep` patterns (settings page or `config:` block) so they keep first-class schemas |
| Silence a server | `/mcp disable <id>`, restore later with `/mcp enable <id>` |
| Tune | All twelve keys are on the plugin's settings page and hot-reload there |

## More details

- **Full config table, `/mcp` command reference, System One decision layer, privacy notes, uninstall state and known boundaries** — [English](docs/configuration.md) · [简体中文](docs/configuration.zh.md)
- **Design rationale and upstream references** — [DESIGN.md](DESIGN.md)
- **Credits** — the meta-tools idea comes from [pi-mcp-adapter](https://github.com/nicobailon/pi-mcp-adapter) by [@nicobailon](https://github.com/nicobailon); this repo is a prompt-side port for dsh that reuses the official client instead of re-implementing connections.

<div align="center">
  <h3>Found it useful? <a href="https://github.com/fan56/dsh-mcp-adapter/stargazers">Give it a Star on GitHub</a><br>Follow the author on <a href="https://xhslink.cn/o/Qf1iWPJZiM">Xiaohongshu</a></h3>
</div>

---

Licensed under the [Apache 2.0-NC License](./LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
