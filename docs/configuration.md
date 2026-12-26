# Configuration and reference

Technical reference for dsh-mcp-adapter: every config key, the `/mcp` command, the System One decision layer, storage and uninstall semantics, and known boundaries. Facts match the remote `main` branch (verified 2026-12-22).

## Configuration

The `config:` block of the `dsh-mcp-adapter` entry is validated against the schema in `src/index.ts` (+ `src/jev/config.ts`). **All twelve keys are declared volatile** (dsh 0.1.7 settings contract): they appear on the plugin's settings page under the entry `dsh-mcp-adapter`, and editing them there applies without restarting the plugin — the fold boundary, catalog and dispatch read the values on their very next use. The one exception is `storageDir`: the storage location itself is read once at plugin start.

| Key | Default | Description |
| --- | --- | --- |
| `prefix` | `"mcp__"` | Tool-name prefix to fold. Non-empty, tool-name characters only (`[A-Za-z0-9_-]{1,64}`) |
| `keep` | `[]` | Name patterns kept native (anchored `*` wildcard). High-frequency tools keep first-class schemas — pi-mcp-adapter's "direct mode" |
| `servers` | `[]` | Server-name whitelist. Empty (default) folds every prefix-matching tool; non-empty restricts fold, catalog and dispatch to the listed servers — all three consult the same list |
| `descriptionLimit` | `200` | Max chars per tool description in the `mcp_list` catalog |
| `storageDir` | `""` | Gate storage directory override; empty = `<dsh home>/storages/mcp-adapter` (read once at plugin start — moving it takes effect on restart) |
| `jevEnabled` | `false` | System One master switch — **default off**: `false` means zero outbound decision calls anywhere; the usage counters keep recording |
| `jevBackend` | `"zen"` | Decision backend: `zen` (free opencode-zen tier) / `native` (typesafe first-party) / `openrouter`. Each needs its own API key (`JEV_ZEN_API_KEY` / `TYPESAFE_API_KEY` / `OPENROUTER_API_KEY`, or the macOS keychain) |
| `jevModel` | `""` | Pinned model id; empty = the backend's default resolved at call time (`jev-1.13-free` / `jev-1.13.0` / `typesafe/jev-1.13`) — an upgrade is a deliberate act |
| `jevTimeoutMs` | `3000` | Per-request timeout in ms; one attempt, no retry — the calling lane's next cadence is the retry |
| `jevSecretFile` | `""` | Extra literal secrets for the outbound secret gate (`JEV_SECRET_FILE` semantics); swapping the path hot-reloads the list |
| `jevLayaFallback` | `false` | **Default off**: also call a local laya endpoint on every decision request; its answer is logged for comparison and takes over only when the primary backend fails (degraded) |
| `jevLayaUrl` | `"http://127.0.0.1:8000/v1/systemone"` | The local laya-serve endpoint for the pace-maker |

Example:

```yaml
config:
  keep:
    - mcp__fs__read_file
    - mcp__github__*
  servers:
    - fs
    - github
```

**Trust boundary.** By default every `prefix`-matching tool is folded — the prefix is a naming convention, not a security boundary, so tools registered by third-party plugins that happen to use `mcp__*` names fold too. To trust only the official client's servers, list them explicitly in `servers`; everything else stays native (still callable directly, just outside the meta-tools).

## The two meta-tools

- **`mcp_list`** — compact catalog grouped by server: names + truncated descriptions, no schemas. `tool` expands one tool's full schema on demand; `server` filters; `query` returns a relevance-ranked subset (lexical prefilter over names and descriptions first — deterministic, no network — then an optional decision-backend rerank); `verbose` inlines everything. A no-argument call is the full catalog and makes no decision call. The answer to a `query` states how many tools matched in total and points back at the unfiltered catalog.
- **`mcp_call`** — dispatches `{ tool, arguments }` to the still-registered definition, passing the run context through. Only accepts `prefix`-matching tools (and, when `servers` is set, whitelisted servers) — it can never bypass another tool's own pre-execute pipeline. `output.render` is delegated to the dispatched child and its `finalizeContent` is forwarded with the same run-execution object, so image-bearing results still project to durable attachment references.

Pipeline nuance: pre-execute / guard / post-execute stages that match by the child tool's name (`mcp__server__tool`) never fire for folded calls — the registry only sees the outer `mcp_call`. To gate MCP usage (approvals, policy), guard **`mcp_call` itself**.

## `/mcp` command

The plugin registers one slash command on the platform `commands` service — consumed softly: a host without that service still gets folding and both meta-tools (one log warning instead of `/mcp`).

| Form | Output |
| --- | --- |
| `/mcp` or `/mcp list` | Tree overview — every server line carries its stable `[<id>]`; disabled ones show `⏸ disabled` and hide their tools; closed by a folding-health footer |
| `/mcp list <name>` | Matching a server → its full tool list (a disabled server adds a `⏸` note); matching a full tool name → full description + complete input schema |
| `/mcp config` | The effective `prefix` / `keep` / `servers` / `descriptionLimit`, each with its hitting tools, plus the persistent enable/disable inventory, the seven `jev*` settings and the recorded usage counters |
| `/mcp suggest` | The current keep-suggestion batch: per tool a probability, a band, the usage evidence and the exact `keep` fragment, plus recorded totals. Read-only — writes nothing to `keep`, `prefix` or the gate |
| `/mcp disable <id>` | Latch a whole server off: its tools force-fold out of every prompt (keep and `servers` exemptions included), it disappears from the catalog, and `mcp_call` refuses it with an `/mcp enable <id>` hint |
| `/mcp enable <id>` | Restore it under the same stable id |

Any other form answers with usage. Descriptions in the tree views are capped at one line (`TREE_DESCRIPTION_LIMIT = 100` chars); the configurable `descriptionLimit` remains the ceiling for catalog-shaped data (`mcp_list`, `/mcp config`). Output beyond 400 lines (`MCP_OUTPUT_LINE_LIMIT`) is truncated with a hint to narrow via `/mcp list <server>`.

### Stable server ids

Every server observed by `/mcp` gets a stable numeric id (`1..99`, smallest free first, `MCP_SERVER_ID_LIMIT = 99`), persisted in the plugin's own gate file at `<dsh home>/storages/mcp-adapter/gate.json` (machine state — deliberately a file, not a settings-page field). Ids survive restarts and re-sync gaps and are never recycled — an id always names the same server. When all 99 are taken the `/mcp` views label it explicitly (`id space exhausted (99/99): N server(s) beyond the cap cannot be gated`, plus a marker on each affected group).

### Disable is gate-style, not a disconnect

The official client exposes no disconnect API, so tools stay registered and connections keep running — gating only removes them from the prompt, the catalog and dispatch. All three latches judge through one shared verdict, so they can never disagree with each other or with what `/mcp` displays. Enable/disable persist through the gate file (atomic tmp+rename writes; a corrupt document warns once at startup and degrades to everything-enabled, and the next allocation write heals it). If the storage location cannot be written at all, everything still works and only the toggles answer with a persistence error.

One real boundary: the latch is prompt-side (catalog/dispatch); native direct calls to a remembered `mcp__server__tool` name may still execute — for hard enforcement pair with pipeline guards or `tools.restrict()`.

### Folding-health footer

The overview footer reads `meta-tools: mcp_list/mcp_call live · folding ACTIVE — folded N, kept M · ~X chars of schema out of prompt` while the meta-tools are live and at least one tool folds. X counts raw JSON-schema characters, deliberately not tokens. On a provider-owned host (dsh ≥ 0.2.2-rc.1, where tool declarations are appended after the waterfall) it reads `folding UNAVAILABLE — this host keeps tool declarations provider-owned (dsh >= 0.2.2-rc.1); mcp_list/mcp_call keep working, full schemas are passing through`. Otherwise it degrades to a fail-open (or nothing-to-fold) notice.

Status is **two-state**: a server appears when its tools are visible in your scope — absence does not prove it is disabled (it may be reconnecting); the official client exposes no connection state.

## System One decision layer (optional, off by default)

An optional decision layer: with `jevEnabled: false` the plugin makes no outbound decision call anywhere and behaves exactly as before. With it on, three things happen — and all three are advisory.

**Usage accounting (always on, never networked).** Every finished `mcp_call` dispatch, successes and failures alike, is counted per tool (`calls`, `errors`, first/last used) into `usage.json` in the gate directory, right beside `gate.json`. This runs regardless of `jevEnabled`, so turning the switch on later reuses everything already counted.

**Keep suggestions.** Every 20 recorded calls — crossing 20, 40, 60 … (`SUGGEST_BATCH_EVERY = 20`) — the plugin asks the decision backend, in one batched background request, which of the currently *folded* tools that were actually called earn a permanent place in every prompt. The dispatch that crossed the threshold returns long before any of this runs; nothing awaits it. The answer is written to `suggestions.json`; a failed round leaves the previous batch exactly as it was. `/mcp suggest` renders the current batch — probability, band, usage evidence, and the `keep` fragment the row would translate to. The view says so itself: `display only — nothing was written to keep, prefix, or the server gate.` **This plugin never edits your configuration** — no decision path writes `keep`, `prefix` or the server gate on its own.

**Model-facing searches.** The same backend, asked by the model rather than by the counter, powers two seams:

- `mcp_list { "query": "..." }` — a subset view: lexical prefilter first, optional rerank on top (see above).
- `mcp_call` with an unregistered tool name — the error keeps its original sentence and gains a `Did you mean: "…"?` tail, ordered by a lexical near-miss pass (edit distance first, then shared name tokens) and optionally reranked. The tail always labels its order source (`lexical` or `jev reranked`), so an unranked guess never reads like a ranked one.

**Fail-open.** An unreachable, slow or unhelpful backend is indistinguishable from a disabled one — every decision path falls back to the lexical behavior it had before; a failed suggestion round costs only that round's rows.

### Privacy

The counters, the suggestions and the decision log (`decisions.jsonl`) never leave the machine — they are files in the gate directory. With `jevEnabled` on, tool names, the leading 200 chars of their descriptions (whitespace-normalized), the usage counts and the model's query text **do** go out to the decision backend as question context. Every outbound body is scanned by a built-in secret gate — 13 rules: JWT, OpenRouter/Anthropic/OpenAI keys, GitHub token + PAT, GitLab token, Slack token, AWS access + temp keys, Google API key, PEM private-key blocks — plus whatever literals you list in `jevSecretFile`; a hit aborts the call before anything leaves the process. `jevBackend` decides where: `zen` (opencode-zen free tier, default), `native` (typesafe first-party) or `openrouter`.

### Not the local laya backend — not yet

**Leave `jevLayaFallback` off.** The repo's own measurement against laya 0.3.20, head-to-head with the free `zen` tier on this plugin's three seams (real MCP catalogs, driven through `jevAskDual` in parallel):

| Seam | zen (free) | laya 0.3.20 | pure lexical |
| --- | --- | --- | --- |
| keep suggestions (12 tools, batched noul) | AUC **1.000** — hot 0.71 / borderline 0.48 / fold 0.11 | AUC **0.333**, worse than chance: every probability lands in 51–55% | — |
| `mcp_list {query}` ranking (10 queries) | **8/10** | 4/10 — ranks `read_file` below a SQL `query` | 6/10 |
| did-you-mean rerank (6 misspellings) | 5/6 | 4/6 | 5/6 |
| Chinese query, semantic fallback (5 queries) | **5/5** | 1/5 — anchors on one tool regardless of the query | 0 (no lexical match) |

laya answers roughly 8–10× faster (70 ms–1 s vs 0.6–6 s), but cannot read the call-frequency signal the keep suggestion is about, and cross-language query matching is where it collapses. laya's own runtime warns that the bundled checkpoint's confidence values are uncalibrated. The pace-maker stays a degraded-mode safety net only: when the primary backend fails, laya's answer takes over **degraded** — relative order only, never absolute scores, and keep suggestions are skipped that round. Both sources' verdicts still land in `decisions.jsonl`.

## Uninstall

```sh
dsh plugin --profile <name> remove @aiwayds/dsh-mcp-adapter
```

The host splices the `dsh.profile.bundles` entry and drops the patch layer. One thing deliberately **stays**: the gate file `~/.dsh/storages/mcp-adapter/gate.json` (`$DSH_HOME` honors an override) — the stable server ids and the disabled gates. It is never pruned by design: reinstall and every server keeps the same id it had before. To purge that state too, delete the `storages/mcp-adapter/` directory yourself; ids re-allocate from scratch on reinstall.

Upgrading from a dsh 0.1.5 install: the old `mcp-adapter:` section of `settings.yaml` (which the 0.1.7 host renames to `settings.yaml.imported` after its one-shot import) is **absorbed once automatically**: on the next plugin boot, if no gate file exists yet, the stable ids and the disabled set are read from `settings.yaml.imported` (fallback: the still-present `settings.yaml`), sanitized and written into `gate.json` — no `/mcp disable <id>` re-latching needed. The pass is recorded in `storages/mcp-adapter/legacy-import.json` (a present marker means it never re-runs; an existing `gate.json` is left untouched). Your `config:` values carry over unchanged.

## Notes and boundaries

- **Code Mode**: under `mode: 'code'` the wire already collapses to `run_code`; this plugin is a no-op there.
- **Host resource tools (dsh ≥ 0.1.6)**: the host ships `@deepseek-ai/dsh-mcp-resources` — `list_mcp_resources`, `list_mcp_resource_templates`, `read_mcp_resource`, none carrying the `mcp__` prefix. They never enter the fold path and surface natively; `keep` only promotes names matching the prefix.
- **Load position**: loaded through host composition (the `cordis.patch.yml` `insert`) the adapter is global — every agent's assemblies are folded. Loaded through an agent-scoped context instead, it applies only to that agent.
- **Waterfall order**: an assemble listener registered *before* this plugin that adds `mcp__*` schemas after its own `next()` would escape the fold — this plugin folds what the assembled prompt contains when its listener runs. No such listener exists upstream today.
- **Server names** in the catalog are derived heuristically as the first `__`-delimited segment after the prefix; the official client constrains server names to `[A-Za-z0-9_-]{1,32}`.
- **Coexistence**: works alongside [ben7am1n/dsh-mcp-proxy](https://github.com/ben7am1n/dsh-mcp-proxy) (connection-side proxy, non-colliding tool names).
- **Trade-offs** (same as pi-mcp-adapter): one extra discovery round-trip before the first call, and expanded schemas occupy context once the model pulls them in.

## Development

```bash
npm install && npm run check && npm test
```

`@deepseek-ai/*` types resolve from the global dsh closure via `scripts/link-dsh-closure.mjs` (run automatically by `precheck`) — deliberately absent from `package.json` so a single cordis instance exists in the type graph. Full design rationale: [DESIGN.md](../DESIGN.md).

---

Licensed under the [Apache 2.0-NC License](../LICENSE) (identifier: LicenseRef-Apache-2.0-NC; NC = No Claude, not Non-Commercial). Source-available, not OSI-approved open source. The license text comes from [try-works/apachenc](https://github.com/try-works/apachenc) with its optional automated-agent notice removed. Copyright 2026 fan56.
