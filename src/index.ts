/**
 * dsh-mcp-adapter — prompt-side MCP folding shim for dsh.
 *
 * The official `@deepseek-ai/dsh-mcp-client` registers every discovered MCP
 * tool natively (`mcp__<server>__<tool>`), so every assembled prompt carries
 * the full JSON Schema of every MCP tool. This plugin keeps that client as
 * the connection layer (transport, reconnect, `list_changed` re-sync — all
 * upstream) and intervenes only at prompt assembly:
 *
 * - every prefix-matching tool schema is folded out of the assembled prompt
 *   (`system-prompt/assemble` waterfall), so standing prompt cost is O(1) in
 *   the number of servers and tools, and the tool list stays KV-prefix
 *   stable across server re-syncs. The prefix is a naming convention, not a
 *   trust boundary — third-party tools that happen to use it fold too; set
 *   `servers` to restrict folding (and cataloging/dispatch) to named servers;
 * - two constant meta-tools replace them:
 *   - `mcp_list` — compact catalog grouped by server; `tool` expands one
 *     full schema on demand, `server` filters, `verbose` inlines everything;
 *   - `mcp_call` — dispatches `{ tool, arguments }` to the still-registered
 *     definition, forwarding the run context.
 *
 * Tools stay registered in `ctx.tools`, so TUI rendering and
 * `tools.restrict()` masking keep working — only the prompt payload changes.
 * Pipeline nuance: pre-execute/guard/post-execute stages that match by the
 * child tool's name never fire for folded calls (the registry only sees the
 * outer `mcp_call`) — gate MCP usage by guarding `mcp_call` itself.
 *
 * A read-only `/mcp` slash command (platform `commands` service) surfaces the
 * live state human-side: the server/tool tree, per-server/per-tool details,
 * the effective configuration, and whether folding is active, idle, or in
 * fail-open passthrough. The same command carries the one mutating surface:
 * `/mcp disable <id>` / `/mcp enable <id>` gate a whole server behind all
 * three latches at once — its tools force-fold out of every prompt (keep and
 * `servers` whitelist exemptions included), it disappears from the catalog,
 * and `mcp_call` refuses it with an enable hint. Each server gets a stable
 * numeric id (1..99, smallest free first) persisted in the plugin's own gate
 * file under the dsh home (`storages/mcp-adapter/gate.json`), so ids survive
 * restarts and re-syncs.
 *
 * Child-owned projections are preserved: `mcp_call` delegates its
 * `output.render` to the dispatched child and forwards the child's
 * `finalizeContent` with the exact same run-execution object, so
 * image-bearing MCP results still project to durable attachment references
 * instead of inlining base64 into the context.
 *
 * Fail-open: unless BOTH meta-tools resolve (in the assembling scope) to
 * exactly this plugin's definitions, assemblies pass through untouched — a
 * broken adapter must never make MCP tools undiscoverable. Under Code Mode
 * the wire already collapses to `run_code`, so this plugin is a natural no-op.
 *
 * Host posture (dsh 0.2.2-rc.1): tool declarations became provider-owned —
 * the `system-prompt/assemble` waterfall now transforms a `PromptPresentation`
 * (sections/contexts/variables only) and the host appends the provider-
 * collected `tools` AFTER the waterfall. The fold seam is structurally gone
 * there, so the waterfall listener feature-detects: presentations that carry
 * `tools` (hosts up to 0.2.1-rc.x) fold exactly as before; tools-less
 * presentations pass through untouched and `/mcp` reports folding as
 * UNAVAILABLE instead of claiming savings that never happen. Meta-tools,
 * catalog, dispatch, gating, and the command surface are unaffected — they
 * live entirely in the tools service.
 *
 * All decision logic is exported as pure functions; the only Cordis calls
 * live in {@link apply}.
 *
 * @module @aiwayds/dsh-mcp-adapter
 */

import { mkdir, rename, writeFile } from 'node:fs/promises'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve as resolvePath } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import z from '@deepseek-ai/schemastery'
import type { ContentBlock, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { ToolDefinition, ToolExecution, ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { projectToolSchema } from '@deepseek-ai/dsh-tools'

/** Visible tool schemas: rc.1 ToolsService uses getAll()+projection; legacy doubles expose schemas(). */
function visibleSchemas(tools: { getAll?: (scope?: object) => readonly ToolDefinition[], schemas?: (scope?: object) => readonly ToolDefinition[] }, scope?: object): readonly ToolSchema[] {
  if (typeof tools.getAll === 'function') {
    return (scope === undefined ? tools.getAll() : tools.getAll(scope)).map(d => projectToolSchema(d, false))
  }
  return (scope === undefined ? tools.schemas!() : tools.schemas!(scope)) as readonly ToolSchema[]
}
// System One (jev) decision wiring: the seven volatile settings keys, the
// decisions.jsonl telemetry sink, the three business seams, and the pure
// lexical rankers every seam degrades to.
import { JEV_CONFIG_FIELDS } from './jev/config.ts'
import type { JevConfigValue } from './jev/config.ts'
import { createDecisionLog } from './jev/log.ts'
import { askKeepSuggestions, rankDidYouMean, rankListQuery } from './jev/seams.ts'
import type { JevRuntime } from './jev/seams.ts'
import { didYouMeanCandidates, didYouMeanMessage, mergeNameOrder, rankByQuery, tokenize } from './rank.ts'
import type { DidYouMeanSource, RankCandidate } from './rank.ts'
import { DID_YOU_MEAN_LIMIT, LIST_RESULT_LIMIT, RANK_CANDIDATE_LIMIT } from './rank.ts'
import {
  createUsageStore,
  keepSuggestionFragment,
  readSuggestions,
  shouldRunSuggestBatch,
  usageSuggestCandidates,
  usageToolCount,
  writeSuggestions,
  SUGGEST_BATCH_EVERY,
} from './usage.ts'
import type { SuggestionRecord, UsageStore } from './usage.ts'
// alpha.3 split package: JsonValue no longer re-exports from the dsh-tools
// root (it lives in dsh-util-values now).
import type { JsonValue } from '@deepseek-ai/dsh-util-values'
import type { ScopeKey } from '@deepseek-ai/dsh-scope'
// Side-effect type imports: declaration-merge the `tools`, `commands` and
// `settings` services onto Context and the `system-prompt/assemble` waterfall
// onto Events.
import type {} from '@deepseek-ai/dsh-tools'
import type {} from '@deepseek-ai/dsh-system-prompt'
import type {} from '@deepseek-ai/dsh-commands'

/** Cordis plugin name used by loader diagnostics. */
import { mountUiSurface, type McpServerSnapshot, type McpUiSnapshot } from './ui-surface.ts'
export const name = 'mcp-adapter'

/**
 * Services required by this plugin — deliberately just `tools`. The platform
 * `commands` service is consumed SOFTLY at runtime ({@link apply} mounts it
 * via `ctx.inject`): listing it here would refuse to load the whole plugin on
 * hosts that do not compose commands, taking folding down with the command.
 */
export const inject = ['tools']

/** Registered slash-command name (read-only status surface). */
export const MCP_COMMAND_NAME = 'mcp'

/** Max rendered lines of any /mcp output before truncation kicks in. */
export const MCP_OUTPUT_LINE_LIMIT = 400

/**
 * Description cap for TREE views (`/mcp` overview and server listing): keep
 * each tool to one readable line. The configurable `descriptionLimit`
 * remains the ceiling for catalog-shaped data (`mcp_list`, `/mcp config`);
 * full multi-paragraph descriptions belong in `/mcp list <tool>` detail.
 */
export const TREE_DESCRIPTION_LIMIT = 100

/** Registered name of the catalog meta-tool. */
export const MCP_LIST_TOOL_NAME = 'mcp_list'

/** Registered name of the dispatch meta-tool. */
export const MCP_CALL_TOOL_NAME = 'mcp_call'

/** Default catalog description truncation. */
const DEFAULT_DESCRIPTION_LIMIT = 200

/** Default tool-name prefix to fold. */
const DEFAULT_PREFIX = 'mcp__'

/** Valid fold prefix: non-empty, tool-name characters only. */
const PREFIX_PATTERN = /^[A-Za-z0-9_-]{1,64}$/

// ---- Server enable/disable (pure) ----

/** Upper bound of the stable per-server id space. */
export const MCP_SERVER_ID_LIMIT = 99

/**
 * dsh 0.1.7 note: the runtime settings registry this state used to live in
 * (`settings.register('mcp-adapter', …)` on the 0.1.5 `SettingsScope`) is
 * gone — 0.1.7 settings are the projection of a plugin's `Config` schema and
 * volatile fields are user-editable values, which a machine-maintained id
 * registry must never be. The gate therefore persists through the plugin's
 * OWN file under the dsh home (same seam as dsh-cron/dsh-vault):
 * `<dsh home>/storages/mcp-adapter/gate.json`.
 */
export const MCP_ADAPTER_STORAGE_DIRNAME = 'mcp-adapter'

/** The gate document file name inside {@link MCP_ADAPTER_STORAGE_DIRNAME}. */
export const GATE_FILE_NAME = 'gate.json'

/**
 * The persisted gate state (one gate.json document). `serverIds` maps every
 * OBSERVED server name to its stable id and is never pruned — enable/disable
 * never recycles an id, so an id always means the same server, even across
 * restarts and temporary re-sync gaps.
 */
export interface ServerIdRegistry {
  /** Observed server name -> stable id (1..99), assigned smallest-free-first. */
  serverIds: Record<string, number>
  /** Ids currently gated off; entries whose mapping exists nowhere are inert. */
  disabled: number[]
}

/**
 * Read-side snapshot of the registry the three latches consult. Structurally
 * a superset of {@link ServerIdRegistry}; everything (config objects included)
 * shaped like this qualifies, so production hands the gate store's frozen
 * mirror straight in.
 */
export interface ServerGateState {
  readonly serverIds: Readonly<Record<string, number>>
  readonly disabled: readonly number[]
}

/** Gate snapshot meaning "nothing observed, nothing disabled". */
export const EMPTY_SERVER_GATE: ServerGateState = { serverIds: {}, disabled: [] }

/** Whether one number is an allocatable server id. */
function isValidServerId(id: unknown): id is number {
  return typeof id === 'number' && Number.isInteger(id) && id >= 1 && id <= MCP_SERVER_ID_LIMIT
}

/**
 * Coerce any resolved settings value into a trustworthy gate snapshot. The
 * schema already validates at resolve time, but every latch judges from THIS
 * function's output, so corrupt or hand-edited documents degrade to "some
 * entries ignored" instead of wedging folding or dispatch.
 */
export function normalizeServerGate(raw: unknown): ServerGateState {
  if (typeof raw !== 'object' || raw === null) return EMPTY_SERVER_GATE
  const rawIds = (raw as { serverIds?: unknown }).serverIds
  const rawDisabled = (raw as { disabled?: unknown }).disabled
  // One id must name exactly one server: on duplicate ids first mapping wins.
  const taken = new Set<number>()
  const serverIds: Record<string, number> = {}
  if (typeof rawIds === 'object' && rawIds !== null && !Array.isArray(rawIds)) {
    for (const [name, id] of Object.entries(rawIds as Record<string, unknown>)) {
      if (name !== '' && isValidServerId(id) && !taken.has(id)) {
        taken.add(id)
        serverIds[name] = id
      }
    }
  }
  const seen = new Set<number>()
  const disabled: number[] = []
  if (Array.isArray(rawDisabled)) {
    for (const entry of rawDisabled) {
      if (isValidServerId(entry) && !seen.has(entry)) {
        seen.add(entry)
        disabled.push(entry)
      }
    }
  }
  return { serverIds, disabled }
}

/**
 * THE shared disabled verdict — all three latches (waterfall fold, catalog,
 * mcp_call dispatch) and every /mcp renderer judge through this one function,
 * so the gating can never disagree with itself. An unmapped server (or an
 * absent snapshot, or the degenerate empty server segment) is ENABLED:
 * gating requires positive evidence, keeping fail-open direction.
 */
export function isServerDisabled(server: string, gate?: ServerGateState): boolean {
  if (gate === undefined || server === '') return false
  const id = gate.serverIds[server]
  return id !== undefined && gate.disabled.includes(id)
}

/** Outcome of {@link allocateMissingServerIds}. */
export interface ServerIdAllocation {
  /** Next registry: a fresh object; inputs are never mutated. */
  registry: ServerIdRegistry
  /** Servers left unassigned because the 1..99 space ran out. */
  unassigned: string[]
  /** Names that received a NEW id in this pass (empty in steady state). */
  added: string[]
}

/**
 * Assign the smallest free id (1..99) to every listed server not yet mapped.
 * Existing mappings are kept verbatim (id stability across restarts); the
 * allocation never mutates its input. Call this whenever /mcp observes the
 * live server set, then persist `{@link ServerIdAllocation.registry}` when
 * `added` is non-empty.
 */
export function allocateMissingServerIds(
  state: ServerGateState | undefined,
  servers: readonly string[],
): ServerIdAllocation {
  const source = normalizeServerGate(state)
  const serverIds: Record<string, number> = { ...source.serverIds }
  // Disabled ids stay burned even when their server vanished from the map
  // (hand-edited documents): a fresh assignment must never inherit a stale
  // disabled flag it did not ask for.
  const used = new Set<number>([...Object.values(serverIds), ...source.disabled])
  const added: string[] = []
  const unassigned: string[] = []
  for (const server of servers) {
    if (server === '' || serverIds[server] !== undefined) continue
    let id = 1
    while (used.has(id)) id += 1
    if (id > MCP_SERVER_ID_LIMIT) {
      unassigned.push(server)
      continue
    }
    used.add(id)
    serverIds[server] = id
    added.push(server)
  }
  return { registry: { serverIds, disabled: [...source.disabled] }, unassigned, added }
}

/** Reverse lookup: which server (if any) carries this id today. */
export function serverNameById(registry: ServerGateState | undefined, id: number): string | undefined {
  if (registry === undefined) return undefined
  for (const [name, mapped] of Object.entries(registry.serverIds)) {
    if (mapped === id) return name
  }
  return undefined
}

/** Outcome of {@link setServerDisabledState}. */
export interface ServerToggleOutcome {
  /** Next registry (fresh object); unchanged content when nothing applied. */
  registry: ServerIdRegistry
  /** Whether the disabled set actually moved. */
  changed: boolean
}

/**
 * Apply one enable/disable toggle for a MAPPED server onto a copy of the
 * registry. Unmapped servers are no-ops (`changed: false`). Enabling never
 * removes the id mapping — re-disabling later reuses the same number.
 */
export function setServerDisabledState(
  state: ServerGateState | undefined,
  server: string,
  disable: boolean,
): ServerToggleOutcome {
  const source = normalizeServerGate(state)
  const id = source.serverIds[server]
  const has = id !== undefined && source.disabled.includes(id)
  // Disable without a mapping (or already disabled) is inert; enable just
  // filters — both keep the id mapping untouched.
  const nextDisabled = disable
    ? id === undefined || has ? [...source.disabled] : [...source.disabled, id].sort((a, b) => a - b)
    : source.disabled.filter(entry => entry !== id)
  return {
    registry: { serverIds: { ...source.serverIds }, disabled: nextDisabled },
    changed: disable ? id !== undefined && !has : has,
  }
}

// ---- Gate persistence (file-backed; the 0.1.5 settings namespace is gone) ----

/**
 * The live gate handle production hands to the three latches and the /mcp
 * command: an in-memory mirror loaded once at apply time, written through to
 * the gate file on every persist. Reads never throw and never touch the disk;
 * writes may (and the command surface turns a failed write into a structured
 * error while the mirror keeps its previous value — "state unchanged").
 */
export interface GateStore {
  /** Current normalized snapshot (corrupt input already sanitized away). */
  get(): ServerGateState
  /** Persist one complete next registry; the mirror moves only after the file landed. */
  write(next: ServerIdRegistry): Promise<void>
}

/** The warning seam {@link createFileGateStore} reports boot-time problems through. */
export type GateWarn = (message: string) => void

/** Resolve the dsh home (`DSH_HOME`, else `~/.dsh`) — same seam as dsh-cron/dsh-vault. */
export function resolveDshHome(): string {
  return process.env.DSH_HOME !== undefined && process.env.DSH_HOME !== ''
    ? process.env.DSH_HOME
    : join(homedir(), '.dsh')
}

/**
 * Absolute gate directory for one `storageDir` config value: empty (default)
 * means `<dsh home>/storages/mcp-adapter`, anything else is the override used
 * verbatim (resolved).
 */
export function resolveGateDir(configured: string): string {
  return configured.trim() === ''
    ? join(resolveDshHome(), 'storages', MCP_ADAPTER_STORAGE_DIRNAME)
    : resolvePath(configured)
}

/**
 * Load the gate mirror from one gate file. A missing file is the fresh-install
 * zero state (silent); an unreadable or unparseable one is warned about once
 * here and degrades to the empty gate — every server counts as enabled, the
 * fail-open hard requirement.
 */
function loadInitialGate(file: string, warn: GateWarn): ServerGateState {
  try {
    return normalizeServerGate(JSON.parse(readFileSync(file, 'utf8')))
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      warn(
        `mcp-adapter: the persisted enable/disable state at ${file} is unreadable `
        + `(${error instanceof Error ? error.message : String(error)}) `
        + '— starting from an empty gate (every server enabled)',
      )
    }
    return EMPTY_SERVER_GATE
  }
}

/**
 * Build the production gate store over one directory. The initial read is
 * synchronous (boot-time, once); writes land atomically (tmp file + rename)
 * so a crash mid-write can never leave a torn document, and the in-memory
 * mirror only advances after the file is durably renamed into place.
 *
 * Legacy absorption (one-time, 0.1.5 → 0.1.7): on a FRESH gate — no
 * gate.json yet — the machine state from the removed settings registry is
 * absorbed once from the host's legacy settings documents (see
 * {@link absorbLegacyGate}). Opt-in through `options.home`: the legacy
 * documents are a HOME-level concern (not this store's `dir`), and stores
 * built without a home (bare test harnesses) stay exactly as isolated as
 * before.
 */
export function createFileGateStore(dir: string, warn: GateWarn, options: GateStoreOptions = {}): GateStore {
  const file = join(dir, GATE_FILE_NAME)
  const hadGateFile = existsSync(file)
  let mirror = loadInitialGate(file, warn)
  if (!hadGateFile) {
    // Fresh install: one chance to take over the pre-0.1.7 gate state.
    mirror = absorbLegacyGate(mirror, dir, warn, options)
  }
  return {
    get: () => mirror,
    async write(next: ServerIdRegistry): Promise<void> {
      // Copy-on-write payload: the document is complete and self-contained,
      // exactly what the old wholesale settings `replace` guaranteed.
      const payload = JSON.stringify(
        { serverIds: { ...next.serverIds }, disabled: [...next.disabled] },
        null, 2,
      ) + '\n'
      await mkdir(dir, { recursive: true })
      const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
      await writeFile(tmp, payload, 'utf8')
      await rename(tmp, file)
      mirror = normalizeServerGate(next)
    },
  }
}

// ---- Legacy settings absorption (one-time, 0.1.5 → 0.1.7) ----

/**
 * dsh 0.1.7 renamed the old `<home>/settings.yaml` to
 * `settings.yaml.imported` after a one-shot import keyed by "section name =
 * entry id". This plugin's old `mcp-adapter:` section (the machine-maintained
 * id registry / disabled set) does not match the entry id `dsh-mcp-adapter`
 * and was silently dropped by the host — the state lives on only in the
 * renamed document. {@link absorbLegacyGate} recovers it once into the
 * plugin's own gate.json.
 */

/** Legacy host settings documents, in read priority order. */
export const LEGACY_SETTINGS_FILES = ['settings.yaml.imported', 'settings.yaml'] as const

/** Legacy top-level section name in the old settings document. */
export const LEGACY_GATE_SECTION = 'mcp-adapter'

/** Audit marker file name: `<home>/storages/mcp-adapter/<name>`. */
export const LEGACY_IMPORT_MARKER = 'legacy-import.json'

/** Marker outcomes written for every settled absorption pass. */
export type LegacyGateOutcome =
  | 'imported' // state absorbed and persisted to gate.json, marker written
  | 'no-op' // section found but nothing survived decoding/normalization, marker written
  | 'no-legacy' // neither legacy document exists, marker written
  | 'no-section' // documents exist without an `mcp-adapter:` section, marker written

/**
 * Decode one YAML scalar of the old settings document — the shapes the 0.1.5
 * writer actually produced (plain scalars, booleans, and quoted single-line
 * flow-JSON payloads). A value that opens a quote it does not close on the
 * same line is a FOLDED long scalar (dumpers wrap at 80 columns):
 * unparseable here by design, so the key is skipped — never a half-read
 * value.
 */
function decodeLegacyScalar(raw: string): unknown {
  const value = raw.trim()
  if (value === '' || value === 'null' || value === '~') return undefined
  if (value === 'true') return true
  if (value === 'false') return false
  const quote = value[0]
  const closed = value.length >= 2 && value[value.length - 1] === quote
  if (quote === "'" || quote === '"') {
    if (!closed || value.length < 2) return undefined // folded / unterminated — skip
    if (quote === '"') {
      // Double-quoted payloads are JSON-compatible as-is.
      try {
        return JSON.parse(value)
      } catch {
        return undefined
      }
    }
    return value.slice(1, -1).replace(/''/g, "'")
  }
  const hash = value.indexOf(' #')
  return hash >= 0 ? value.slice(0, hash).trim() : value
}

/**
 * Extract the top-level `mcp-adapter:` section of the old settings document.
 * Handles both shapes the 0.1.5 writer produced:
 * - single-line values (`serverIds: '{"fs": 1}'`, `disabled: '[1]'`);
 * - block collections (`serverIds:` followed by deeper-indented
 *   `name: <int>` lines; `disabled:` followed by `- <int>` lines).
 * Everything else (comments, folded scalars, nested junk) is skipped.
 * undefined = no section found. Pure function — tests run it against
 * literal strings.
 */
export function legacyGateSection(text: string): { serverIds?: unknown; disabled?: unknown } | undefined {
  const lines = text.split('\n')
  const start = lines.findIndex(line => /^mcp-adapter:\s*(#.*)?$/.test(line))
  if (start < 0) return undefined
  const section: { serverIds?: unknown; disabled?: unknown } = {}
  const ids: Record<string, number> = {}
  const seq: number[] = []
  let block: { key: 'serverIds' | 'disabled'; indent: number } | undefined
  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.trim() === '' || /^\s*#/.test(line)) continue
    if (/^\S/.test(line)) break // the next top-level key ends the section
    const indent = line.length - line.trimStart().length
    if (block !== undefined && indent > block.indent) {
      // Children of an open block collection carry the machine state.
      if (block.key === 'serverIds') {
        const entry = /^([^\s:#]+):\s*(\d+)\s*(?:#.*)?$/.exec(line.trim())
        if (entry !== null) ids[entry[1]] = Number(entry[2])
      } else {
        const entry = /^-\s*(\d+)\s*(?:#.*)?$/.exec(line.trim())
        if (entry !== null) seq.push(Number(entry[1]))
      }
      continue
    }
    block = undefined
    const match = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]?(.*)$/.exec(line.trim())
    if (match === null) continue // nested shape we do not model — skip the line
    const [, key, rawValue] = match
    if (key !== 'serverIds' && key !== 'disabled') continue
    const value = rawValue.trim()
    if (value === '') {
      // Opens a block collection (or is null — the children decide).
      block = { key, indent }
      continue
    }
    section[key] = decodeLegacyScalar(rawValue)
  }
  if (Object.keys(ids).length > 0) section.serverIds = ids
  if (seq.length > 0) section.disabled = seq
  return section
}

/**
 * Turn one decoded section into the raw candidate {@link normalizeServerGate}
 * sanitizes: flow-JSON strings are JSON-parsed (malformed → undefined, the
 * key degrades to "absent"), already-decoded block collections pass through.
 */
export function legacyGateCandidate(section: { serverIds?: unknown; disabled?: unknown }): { serverIds?: unknown; disabled?: unknown } {
  const fromFlow = (value: unknown): unknown => {
    if (typeof value !== 'string') return value
    try {
      return JSON.parse(value)
    } catch {
      return undefined
    }
  }
  return { serverIds: fromFlow(section.serverIds), disabled: fromFlow(section.disabled) }
}

/** Construction options for {@link createFileGateStore} beyond the two
 *  historical arguments (all optional — bare harnesses change nothing). */
export interface GateStoreOptions {
  /** Summary-line seam for the absorption (default: silent). */
  info?: GateWarn
  /**
   * The dsh home holding the legacy settings documents and the audit marker
   * (production: `resolveDshHome()` at the call site). Absorption runs ONLY
   * when a home is provided — a store built without one never reads outside
   * its own directory.
   */
  home?: string
}

/**
 * The one-time absorption pass over the legacy documents. Marker semantics
 * match the sibling plugins: written for EVERY settled outcome EXCEPT the
 * retry-worthy failure (an unexpected error — no marker, the next boot
 * retries); a present marker short-circuits the whole pass (idempotent — a
 * later manual edit of the imported file must not resurrect old values).
 * Returns the mirror to run on (the absorbed state, or the input unchanged).
 */
function absorbLegacyGate(current: ServerGateState, dir: string, warn: GateWarn, options: GateStoreOptions): ServerGateState {
  try {
    const home = options.home
    if (home === undefined) return current
    const markerPath = join(home, 'storages', MCP_ADAPTER_STORAGE_DIRNAME, LEGACY_IMPORT_MARKER)
    if (existsSync(markerPath)) return current
    const writeMarker = (marker: Record<string, unknown>): void => {
      try {
        mkdirSync(join(markerPath, '..'), { recursive: true })
        writeFileSync(markerPath, `${JSON.stringify(marker, null, 2)}\n`)
      } catch {
        // contained — a missing audit file only costs a re-scan next boot
      }
    }
    const source = LEGACY_SETTINGS_FILES
      .map(name => join(home, name))
      .find(path => existsSync(path))
    if (source === undefined) {
      writeMarker({ at: new Date().toISOString(), outcome: 'no-legacy', source: undefined })
      return current
    }
    const section = legacyGateSection(readFileSync(source, 'utf8'))
    const absorbed = normalizeServerGate(section === undefined ? {} : legacyGateCandidate(section))
    const serverIdCount = Object.keys(absorbed.serverIds).length
    if (serverIdCount === 0 && absorbed.disabled.length === 0) {
      writeMarker({ at: new Date().toISOString(), outcome: section === undefined ? 'no-section' : 'no-op', source })
      return current
    }
    // Persist IMMEDIATELY (sync atomic tmp+rename, the write-through pose):
    // gate.json must exist the moment the state was taken over, so ids and
    // toggles visibly survive the upgrade without waiting for a first write.
    const file = join(dir, GATE_FILE_NAME)
    const payload = JSON.stringify(
      { serverIds: { ...absorbed.serverIds }, disabled: [...absorbed.disabled] },
      null, 2,
    ) + '\n'
    mkdirSync(dir, { recursive: true })
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`
    writeFileSync(tmp, payload, 'utf8')
    renameSync(tmp, file)
    writeMarker({
      at: new Date().toISOString(),
      outcome: 'imported',
      source,
      serverIds: serverIdCount,
      disabled: absorbed.disabled.length,
    })
    options.info?.(
      `mcp-adapter: legacy settings import (${basename(source)} → ${MCP_ADAPTER_STORAGE_DIRNAME}/${GATE_FILE_NAME}): `
      + `serverIds=${serverIdCount}, disabled=${absorbed.disabled.length}`,
    )
    return absorbed
  } catch (error) {
    warn(
      `mcp-adapter: legacy settings absorption failed (ignored — starting from the current gate, retried next boot): `
      + `${error instanceof Error ? error.message : String(error)}`,
    )
    return current
  }
}

// ---- Config ----

/**
 * Live config reference. 0.1.7 settings contract: volatile `Config` fields
 * reach `apply` as host-swapped references — `.get()` snapshots the current
 * value, and a settings-page write swaps the value in place WITHOUT remounting
 * the plugin, so every consumer must read through the reference per use.
 */
export interface VolatileRef<T> {
  get(): T
}

/**
 * Resolved adapter configuration as `apply` receives it. Every knob is
 * user-tunable from the settings page (entry `dsh-mcp-adapter`) and hot-reloads
 * without a plugin restart.
 *
 * The seven `jev*` keys are the System One decision settings (see
 * ./jev/config.ts): the master switch, the backend/model to ask, the request
 * timeout, the outbound secret list, and the local laya pace-maker. They are
 * spread into {@link Config} from `JEV_CONFIG_FIELDS` so the settings schema
 * and this interface cannot drift, and they are read through their volatile
 * refs per use like every other knob.
 */
export interface AdapterConfig extends JevConfigValue {
  /** Tool-name prefix to fold out of assembled prompts. */
  prefix: VolatileRef<string>
  /** Name patterns ("*" wildcard) kept native in the prompt. */
  keep: VolatileRef<string[]>
  /**
   * Server-name whitelist. Empty (default) folds every prefix-matching tool —
   * the prefix is then a naming convention, not a trust boundary. Non-empty
   * folds/catalogs/dispatches ONLY tools of the listed servers; fold, catalog
   * and dispatch all consult the same list.
   */
  servers: VolatileRef<string[]>
  /** Max chars per tool description in the mcp_list catalog. */
  descriptionLimit: VolatileRef<number>
  /**
   * Gate storage directory override; empty (default) =
   * `<dsh home>/storages/mcp-adapter`. Read once at apply time (the store is
   * built there; changing it takes effect on the next plugin restart).
   */
  storageDir: VolatileRef<string>
}

export const Config = z.object({
  // System One decision settings (master switch defaults to false: a fresh
  // install makes ZERO jev calls and behaves exactly like the pre-jev plugin).
  ...JEV_CONFIG_FIELDS,
  prefix: z.string().pattern(PREFIX_PATTERN).default(DEFAULT_PREFIX).volatile(),
  keep: z.array(String).default([]).volatile(),
  servers: z.array(String).default([]).volatile(),
  descriptionLimit: z.number().step(1).min(1).max(Number.MAX_SAFE_INTEGER).default(DEFAULT_DESCRIPTION_LIMIT).volatile(),
  storageDir: z.string().default('').volatile(),
}) as unknown as z<AdapterConfig>

// ---- Keep-pattern matching (pure) ----

/** Compiled keep patterns, keyed by source pattern. */
const keepPatternCache = new Map<string, RegExp>()

/**
 * Compile one keep pattern into an anchored RegExp: `*` matches any run,
 * every other character is literal.
 */
function keepPattern(pattern: string): RegExp {
  let compiled = keepPatternCache.get(pattern)
  if (compiled === undefined) {
    const source = pattern
      .split('*')
      .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('.*')
    compiled = new RegExp(`^${source}$`)
    keepPatternCache.set(pattern, compiled)
  }
  return compiled
}

/**
 * Whether a tool name matches any keep pattern ("*" wildcard, anchored;
 * a pattern without wildcards is an exact name).
 * @param name - the registered tool name.
 * @param patterns - keep patterns from config.
 * @returns whether the tool stays native in the prompt.
 */
export function matchesKeep(name: string, patterns: readonly string[]): boolean {
  return patterns.some(pattern => keepPattern(pattern).test(name))
}

/**
 * Whether the server segment of one prefix-matching tool name passes the
 * optional servers whitelist. An empty list admits every server (the prefix
 * is a naming convention, not a trust boundary); a non-empty list admits
 * only the named servers.
 * @param name - the registered tool name.
 * @param prefix - the configured MCP prefix.
 * @param servers - server-name whitelist from config.
 * @returns whether the tool's server is admitted.
 */
export function isAllowedServer(name: string, prefix: string, servers: readonly string[]): boolean {
  if (servers.length === 0) return true
  return servers.includes(serverOfToolName(name, prefix))
}

/**
 * Whether one tool's schema should be folded out of the prompt: it must
 * carry the configured prefix, belong to a whitelisted server, not match the
 * keep list — and it must never be one of this plugin's own meta-tools,
 * whatever the prefix is configured to (folding them would make every folded
 * MCP tool undiscoverable).
 *
 * Gate override: when the tool's server is DISABLED
 * ({@link isServerDisabled}, shared with catalog/dispatch), its schema folds
 * OUT regardless of keep patterns or the servers whitelist — disablement is
 * strictly stronger than any config exemption.
 * @param name - the registered tool name.
 * @param prefix - tool-name prefix to fold.
 * @param keep - keep patterns from config.
 * @param servers - server-name whitelist from config (default: no filtering).
 * @param gate - live disabled-server snapshot (default/undefined: none).
 * @returns whether the schema leaves the prompt (the tool stays callable).
 */
export function shouldFold(
  name: string,
  prefix: string,
  keep: readonly string[],
  servers: readonly string[] = [],
  gate?: ServerGateState,
): boolean {
  if (name === MCP_LIST_TOOL_NAME || name === MCP_CALL_TOOL_NAME) return false
  if (prefix === '' || !name.startsWith(prefix)) return false
  if (isServerDisabled(serverOfToolName(name, prefix), gate)) return true
  return !matchesKeep(name, keep) && isAllowedServer(name, prefix, servers)
}

// ---- Assembly folding (pure) ----

/** Folding knobs resolved from config. */
export interface FoldOptions {
  /** Tool-name prefix to fold. */
  prefix: string
  /** Name patterns kept native. */
  keep: readonly string[]
  /** Server-name whitelist; empty or omitted admits every server. */
  servers?: readonly string[]
}

/**
 * Structural subset of `PromptAssembly` the folding operates on, so tests
 * can drive it without importing prompt-assembly types. Host posture: this
 * is what the `system-prompt/assemble` waterfall carried up to 0.2.1-rc.x;
 * dsh >= 0.2.2-rc.1 waterfalls a tools-less `PromptPresentation` (tool
 * declarations are provider-owned and appended after the waterfall), so
 * production feature-detects before handing an assembly here.
 */
export interface AssemblyWithTools {
  sections: unknown[]
  contexts: unknown[]
  tools: ToolSchema[]
  variables: Record<string, string | undefined>
}

/**
 * Rewrite one assembled prompt: drop the schemas of foldable tools, keep
 * everything else (sections, contexts, variables, non-MCP tools, meta-tools)
 * untouched.
 *
 * Fail-open contract: with `metaToolsLive` false the assembly object is
 * returned AS-IS (same reference) — folding is only safe while the model can
 * still discover MCP tools through the meta-tools.
 *
 * @param assembly - the post-waterfall assembly.
 * @param options - folding knobs.
 * @param metaToolsLive - whether both meta-tools currently resolve to this
 *   plugin's own definitions in the assembling scope.
 * @param gate - live disabled-server snapshot, fresh per assembly (default:
 *   none disabled).
 * @returns the folded assembly, or the input unchanged when nothing folds.
 */
export function foldPromptAssembly<T extends AssemblyWithTools>(
  assembly: T,
  options: FoldOptions,
  metaToolsLive: boolean,
  gate?: ServerGateState,
): T {
  if (!metaToolsLive) return assembly
  const servers = options.servers ?? []
  const tools = assembly.tools.filter(
    tool => !shouldFold(tool.name, options.prefix, options.keep, servers, gate),
  )
  if (tools.length === assembly.tools.length) return assembly
  return { ...assembly, tools }
}

// ---- Catalog (mcp_list, pure) ----

/** Options for the catalog builder. */
export interface McpListOptions {
  /** Tool-name prefix identifying MCP tools. */
  prefix: string
  /** Max chars per tool description in the catalog. */
  descriptionLimit: number
  /** Server-name whitelist; empty or omitted admits every server. */
  servers?: readonly string[]
  /**
   * Live gate reader (production: the file-backed gate store's current
   * mirror per execution). A callback, not a value: the factory is built
   * once at apply time and must observe later /mcp disable/enable writes.
   */
  getGate?: () => ServerGateState | undefined
  /**
   * Optional async relevance reranker for `{ query }` calls ONLY (production:
   * the System One seam). Called with the candidate pool — the lexical
   * shortlist, or the whole visible catalog when the prefilter matched
   * nothing — and resolves to the preferred order, or to `undefined` to keep
   * the order it was given.
   *
   * Deliberately a promise-returning callback on a SYNCHRONOUS builder: the
   * remote call happens in the async execute layer, and this builder stays a
   * pure function of (args, schemas, options, ranking). Disabled, failed, or
   * absent rerank ⇒ `undefined` ⇒ the given order, i.e. pre-seam behavior.
   */
  rankQuery?: (query: string, candidates: readonly RankCandidate[]) => Promise<readonly string[] | undefined>
}

/** Normalized `mcp_list` arguments. */
export interface McpListArgs {
  /** Expand this tool's full schema (highest priority when set). */
  tool?: string
  /** Filter the catalog to one server. */
  server?: string
  /** Inline every tool's schema in the catalog. */
  verbose?: boolean
  /**
   * Free-text relevance query. Absent (or blank) = the unfiltered catalog,
   * byte-identical to the pre-query behavior; present = a ranked SHORTLIST
   * plus the total match count, never a silent narrowing of the only
   * discovery path the model has.
   */
  query?: string
}

/** One catalog entry; `parameters` is present only when expanded. */
export interface CatalogToolEntry {
  name: string
  description: string
  parameters?: Record<string, unknown>
}

/** One server group in the compact catalog. */
export interface CatalogServerEntry {
  server: string
  tools: CatalogToolEntry[]
}

/**
 * `mcp_list`'s canonical result: catalog, single expansion, or error.
 *
 * The `{ servers }` variant carries four OPTIONAL keys that are present only
 * on a query answer: `query`, `ranked`, `total` and `note`. They are what
 * makes the subset self-describing — the model can see that this is a ranked
 * shortlist of N of M matches and that the full catalog is one no-argument
 * call away, and `ranked: false` says the prefilter matched nothing at all
 * and this is the semantic fallback rather than a ranking. An unqueried
 * catalog omits them entirely, so the wire value stays byte-identical to the
 * pre-seam shape.
 */
export type McpListResult =
  | {
      servers: CatalogServerEntry[]
      query?: string
      ranked?: boolean
      total?: number
      note?: string
    }
  | { tool: { name: string; description: string; parameters: Record<string, unknown> } }
  | { error: string }

/**
 * A precomputed ranking for one `{ query }` catalog call — the seam between
 * the async jev layer and the pure builder. `pool`/`total` are the LEXICAL
 * result (so the builder does not have to redo the work and cannot disagree
 * with the shortlist jev was asked about); `order` is jev's permutation of
 * that pool, absent when there is no opinion (fail-open ⇒ `pool` order).
 */
export interface ListRanking {
  /** The query this ranking was computed for. */
  query: string
  /**
   * The candidate set, at most {@link RANK_CANDIDATE_LIMIT} names: the lexical
   * shortlist, best first — or, under {@link ListRanking.semantic}, the whole
   * visible catalog in registry order.
   */
  pool: readonly string[]
  /** Every lexical match, uncapped — the denominator of the `total` field. */
  total: number
  /** Reranked names, best first (production: the jev answer). */
  order?: readonly string[]
  /**
   * True when the lexical prefilter matched NOTHING and `pool` is instead the
   * SEMANTIC-FALLBACK set: the whole visible catalog, capped, handed to a
   * reranker that can still tell a Chinese query from an English description
   * and an ASCII one cannot. Absent (the ordinary case) = a lexical ranking,
   * and the answer says `ranked: true` with no mention of a fallback.
   */
  semantic?: boolean
}

/**
 * Narrow arbitrary model arguments to the `mcp_list` shape, dropping
 * unknown or mistyped keys instead of throwing (the model misbehaves).
 *
 * A blank `query` is dropped rather than kept: an empty search is not a
 * search, and honoring it would put the catalog on a different code path (the
 * ranked one) for a request that means "show me everything".
 *
 * @param args - raw model arguments.
 * @returns the normalized catalog query.
 */
export function normalizeMcpListArgs(args: unknown): McpListArgs {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return {}
  const raw = args as Record<string, unknown>
  return {
    ...typeof raw.tool === 'string' ? { tool: raw.tool } : {},
    ...typeof raw.server === 'string' ? { server: raw.server } : {},
    ...raw.verbose === true ? { verbose: true } : {},
    ...typeof raw.query === 'string' && raw.query.trim() !== '' ? { query: raw.query } : {},
  }
}

/**
 * Derive the server segment of a registered MCP tool name: the first
 * `__`-delimited segment after the prefix. Heuristic, not a parse: server
 * names are constrained to `[A-Za-z0-9_-]{1,32}` by the official client, so
 * a literal `__` inside a server name (impossible there) would mis-group.
 * @param name - the registered tool name.
 * @param prefix - the configured MCP prefix.
 * @returns the server segment ('' for degenerate names).
 */
export function serverOfToolName(name: string, prefix: string): string {
  return name.slice(prefix.length).split('__')[0]
}

/**
 * Truncate one description to the catalog limit, marking the cut with an
 * ellipsis character (so one char of headroom is reserved). A cut that would
 * land on the LOW half of a surrogate pair backs off one code unit so no
 * orphaned high surrogate is emitted. Whitespace runs (newlines, indents)
 * are collapsed to single spaces FIRST — MCP vendors routinely ship
 * multi-paragraph usage guides as descriptions and catalog lines must stay
 * single-line.
 * @param text - the full tool description.
 * @param limit - max chars in the catalog.
 * @returns the single-line truncated description.
 */
export function truncateDescription(text: string, limit: number): string {
  // Collapse whitespace runs FIRST: MCP vendors routinely ship multi-paragraph
  // usage guides as descriptions, and catalog lines must stay single-line.
  const flat = text.replace(/\s+/gu, ' ').trim()
  if (flat.length <= limit) return flat
  let end = Math.max(0, limit - 1)
  // slice(0, end) excludes text[end]: when that first excluded code unit is
  // a low surrogate, the last included one is its now-orphaned high half.
  const cut = flat.charCodeAt(end)
  if (cut >= 0xDC00 && cut <= 0xDFFF && end > 0) end -= 1
  return `${flat.slice(0, end)}…`
}

/**
 * One catalog candidate between collection and rendering: the full description
 * is what the rankers score (and what jev reads), the truncated one is what
 * the catalog line shows. Keeping both is what lets the ranked path reuse the
 * exact same collection loop as the plain path — one filter contract, one
 * ordering contract, no second implementation to drift.
 */
interface CatalogCandidate {
  readonly name: string
  /** Full description — the lexical score's and jev's text. */
  readonly description: string
  /** `descriptionLimit`-truncated description — the catalog line's text. */
  readonly shown: string
  readonly parameters?: Record<string, unknown>
}

/**
 * Collect the visible catalog candidates in registry order, applying the
 * shared filter contract (never the meta-tools, prefix match, servers
 * whitelist, gate) and an optional server filter. Disabled servers are
 * reported separately instead of vanishing silently.
 */
function collectCatalogCandidates(
  schemas: readonly ToolSchema[],
  options: McpListOptions,
  args: McpListArgs,
  gate?: ServerGateState,
): { candidates: CatalogCandidate[]; gatedAway: string[] } {
  const { prefix, descriptionLimit } = options
  const servers = options.servers ?? []
  const candidates: CatalogCandidate[] = []
  // Servers that passed prefix/whitelist checks but were hidden by the gate.
  const gatedAway: string[] = []
  for (const schema of schemas) {
    // Never catalog the meta-tools themselves, even under a prefix that
    // matches their names.
    if (schema.name === MCP_LIST_TOOL_NAME || schema.name === MCP_CALL_TOOL_NAME) continue
    if (!schema.name.startsWith(prefix)) continue
    if (!isAllowedServer(schema.name, prefix, servers)) continue
    const server = serverOfToolName(schema.name, prefix)
    // Disabled servers vanish from the directory entirely; point-name
    // expansion above remains the structured way to learn why.
    if (isServerDisabled(server, gate)) {
      if (!gatedAway.includes(server)) gatedAway.push(server)
      continue
    }
    if (args.server !== undefined && server !== args.server) continue
    candidates.push({
      name: schema.name,
      description: schema.description,
      shown: truncateDescription(schema.description, descriptionLimit),
      ...args.verbose === true ? { parameters: schema.parameters } : {},
    })
  }
  return { candidates, gatedAway }
}

/** Group already-ordered candidates by server, first-seen order preserved. */
function groupCatalogEntries(
  candidates: readonly CatalogCandidate[],
  prefix: string,
): CatalogServerEntry[] {
  const serversOut: CatalogServerEntry[] = []
  for (const candidate of candidates) {
    const server = serverOfToolName(candidate.name, prefix)
    let group = serversOut.find(entry => entry.server === server)
    if (group === undefined) {
      group = { server, tools: [] }
      serversOut.push(group)
    }
    group.tools.push({
      name: candidate.name,
      description: candidate.shown,
      ...candidate.parameters === undefined ? {} : { parameters: candidate.parameters },
    })
  }
  return serversOut
}

/**
 * The structured error for a catalog that selected nothing — the gate-aware
 * variants come first, so a fully-disabled deployment is never told "nothing
 * is registered".
 */
function emptyCatalogError(
  args: McpListArgs,
  options: McpListOptions,
  gate: ServerGateState | undefined,
  gatedAway: readonly string[],
): { error: string } {
  if (args.server !== undefined && isServerDisabled(args.server, gate)) {
    const id = gate?.serverIds[args.server]
    return { error: `server "${args.server}" is disabled and hidden from the catalog — restore it with "/mcp enable ${String(id)}"` }
  }
  // An unfiltered catalog that found prefix tools but lost ALL of them to
  // the gate must not claim "nothing is registered" (same facts as the
  // filtered path above): name each hidden server with its restore hint.
  if (args.server === undefined && gatedAway.length > 0) {
    const named = gatedAway.map(name =>
      `"${name}" ("/mcp enable ${String(gate?.serverIds[name])}")`).join(', ')
    return { error: `every MCP tool under the "${options.prefix}" prefix belongs to a disabled server and is hidden from the catalog: ${named}` }
  }
  return args.server === undefined
    ? { error: `no MCP tools are registered under the "${options.prefix}" prefix` }
    : { error: `no MCP tools match server "${args.server}"` }
}

/**
 * The SEMANTIC-FALLBACK pool: the whole visible catalog, capped at the jev
 * batch size, in registry order.
 *
 * WHY IT EXISTS: an empty lexical pool does not mean "the catalog is empty",
 * it means "no word of the query appeared in any name or description" — and
 * that is the NORMAL outcome of a Chinese query against English MCP
 * descriptions (context7/deepwiki/github all ship English blurbs), so the old
 * `no MCP tool matches` error was a claim about a search that never ran.
 * Handing the directory over instead lets a semantic reranker answer it, and
 * lets a caller with no reranker show the catalog rather than assert a lie.
 *
 * One definition, shared by the exported prefilter and the ranked builder, so
 * the two can never disagree about what the fallback set is.
 */
function semanticFallbackPool<T extends RankCandidate>(candidates: readonly T[]): T[] {
  return candidates.slice(0, RANK_CANDIDATE_LIMIT)
}

/**
 * Lexical shortlist over an ALREADY collected candidate set — the shared core
 * of {@link listQueryRanking} and the ranked branch of
 * {@link buildMcpListResult}, so the exported prefilter and the builder can
 * never disagree about what "the query matches" means.
 *
 * An EMPTY lexical pool is a semantic fallback, not an error: the pool becomes
 * {@link semanticFallbackPool} and `semantic` says so. The only error left
 * here is a catalog that is genuinely empty (or fully gated) — the one case
 * where "there is nothing to show" is a fact rather than a guess.
 */
function queryRankingFrom(
  query: string,
  args: McpListArgs,
  options: McpListOptions,
  gate: ServerGateState | undefined,
  collected: { candidates: readonly CatalogCandidate[]; gatedAway: readonly string[] },
): { pool: readonly RankCandidate[]; total: number; semantic?: boolean; error?: string } {
  const { candidates, gatedAway } = collected
  if (candidates.length === 0) {
    return { pool: [], total: 0, error: emptyCatalogError(args, options, gate, gatedAway).error }
  }
  const matched = rankByQuery(query, candidates)
  if (matched.length === 0) {
    return { pool: semanticFallbackPool(candidates), total: candidates.length, semantic: true }
  }
  return { pool: matched.slice(0, RANK_CANDIDATE_LIMIT), total: matched.length }
}

/**
 * The lexical relevance shortlist for one `query` catalog call — the pure,
 * synchronous half of seam B. This is both what the jev reranker is asked
 * about and the order that stands when jev is disabled or fails.
 *
 * @param args - the normalized catalog query (must carry a `query`).
 * @param schemas - schemas visible to the calling agent.
 * @param options - catalog knobs.
 * @param gate - live disabled-server snapshot (default: none disabled).
 * @returns the shortlist (name + full description per entry, so a reranker
 *   can ask about them without re-reading the schemas) plus the uncapped
 *   match count. A query the prefilter cannot lexically match comes back
 *   `semantic` with the whole visible catalog as its pool. A structured error
 *   means the catalog itself is empty or fully gated.
 */
export function listQueryRanking(
  args: McpListArgs,
  schemas: readonly ToolSchema[],
  options: McpListOptions,
  gate?: ServerGateState,
): { pool: readonly RankCandidate[]; total: number; semantic?: boolean; error?: string } {
  return queryRankingFrom(
    args.query ?? '',
    args,
    options,
    gate,
    collectCatalogCandidates(schemas, options, args, gate),
  )
}

/**
 * The `note` a `{ query }` answer carries — the one line that tells the model
 * what it is looking at.
 *
 * Two shapes, deliberately distinguishable: the LEXICAL one (frozen: existing
 * sessions and the model's habits read it) and the SEMANTIC-FALLBACK one,
 * which states out loud that nothing matched lexically and what the order it
 * does have came from — so a plain directory can never be read as a ranked
 * shortlist. Both name the no-argument catalog, the discovery path that is
 * always there.
 */
function listQueryNote(
  query: string,
  shown: number,
  total: number,
  semantic: boolean,
  reordered: boolean,
): string {
  const catalog = `call ${MCP_LIST_TOOL_NAME} with no arguments for the full catalog`
  if (!semantic) {
    return `ranked view for query "${query}": ${shown} of ${total} matching tool(s) — ${catalog}.`
  }
  const source = reordered
    ? 'no lexical match, so the order is semantic relevance'
    : 'no lexical match and no semantic rerank, so the order is the catalog registry order'
  return `semantic fallback for query "${query}": ${shown} of ${total} visible tool(s) — ${source}; ${catalog}.`
}

/**
 * The candidate set a `{ query }` answer is built from, resolved identically
 * whether the async layer supplied a ranking or the builder recomputed it (a
 * direct call in tests, or a ranking for a different query): the lexical
 * shortlist when the prefilter matched anything, else the semantic-fallback
 * set. Both branches read the same two functions `queryRankingFrom` does, so
 * the two paths agree by construction.
 */
function queryView(
  query: string,
  candidates: readonly CatalogCandidate[],
  effective: ListRanking | undefined,
): { pool: readonly string[]; total: number; semantic: boolean } {
  if (effective !== undefined) {
    return { pool: effective.pool, total: effective.total, semantic: effective.semantic === true }
  }
  const matched = rankByQuery(query, candidates)
  return matched.length > 0
    ? { pool: matched.slice(0, RANK_CANDIDATE_LIMIT).map(candidate => candidate.name), total: matched.length, semantic: false }
    : { pool: semanticFallbackPool(candidates).map(candidate => candidate.name), total: candidates.length, semantic: true }
}

/**
 * The ranked catalog answer for one `query` call: a self-describing shortlist.
 * `ranked`/`total`/`note` are the contract with the model — it must be
 * impossible to mistake this for the whole catalog.
 *
 * `ranked` is the DISCRIMINATOR, not decoration: `true` means a lexical
 * prefilter actually matched and this is a subset of the matches; `false`
 * means the pool is the semantic fallback (no lexical match at all) and what
 * is shown is a slice of the visible directory, in whatever order survived.
 */
function buildRankedCatalog(
  query: string,
  candidates: readonly CatalogCandidate[],
  options: McpListOptions,
  ranking: ListRanking | undefined,
): McpListResult {
  const effective = ranking !== undefined && ranking.query === query ? ranking : undefined
  const view = queryView(query, candidates, effective)
  const order = effective?.order
  const byName = new Map(candidates.map(candidate => [candidate.name, candidate]))
  const ordered = order === undefined ? view.pool : mergeNameOrder(view.pool, order)
  const shown = ordered
    .map(name => byName.get(name))
    .filter((candidate): candidate is CatalogCandidate => candidate !== undefined)
    .slice(0, LIST_RESULT_LIMIT)
  return {
    servers: groupCatalogEntries(shown, options.prefix),
    query,
    ranked: !view.semantic,
    total: view.total,
    // An EMPTY order is "no opinion", not an order that arrived — the note
    // must not credit a rerank that returned nothing.
    note: listQueryNote(query, shown.length, view.total, view.semantic, (order?.length ?? 0) > 0),
  }
}

/**
 * Build the `mcp_list` result over the currently visible schemas.
 *
 * Priority: `tool` (full single-tool expansion) > catalog (optionally
 * filtered by `server`, optionally `verbose`, optionally ranked by `query`).
 * Unknown or non-MCP `tool`, and any query that selects nothing out of an
 * empty or fully gated catalog, return a structured error — never a throw —
 * so the model can correct itself.
 *
 * A `query` that the LEXICAL prefilter cannot match is NOT an error: it
 * degrades to the semantic fallback (the whole visible catalog, capped, and
 * `ranked: false`), because "no word of the query appeared anywhere" is not
 * "no tool matches" — see {@link semanticFallbackPool}.
 *
 * `query` is a MODEL-EXPLICIT narrowing: it is the only catalog path that
 * consults `ranking` (production: the System One seam), and a missing/failed
 * rerank degrades to the lexical order. With no `query`, this function is the
 * pre-seim builder unchanged.
 *
 * @param args - the normalized catalog query.
 * @param schemas - schemas visible to the calling agent.
 * @param options - catalog knobs.
 * @param gate - live disabled-server snapshot (default: none disabled).
 * @param ranking - precomputed relevance ranking for `args.query`
 *   (production: the async layer's jev answer).
 * @returns the canonical result value.
 */
export function buildMcpListResult(
  args: McpListArgs,
  schemas: readonly ToolSchema[],
  options: McpListOptions,
  gate?: ServerGateState,
  ranking?: ListRanking,
): McpListResult {
  const { prefix } = options
  const servers = options.servers ?? []
  if (args.tool !== undefined) {
    // The meta-tools are visible schemas like any other and can match a
    // pathological prefix (e.g. "mcp_") — never expand them; they are this
    // adapter's own surface, not MCP tools.
    if (args.tool === MCP_LIST_TOOL_NAME || args.tool === MCP_CALL_TOOL_NAME) {
      return { error: `refusing to expand "${args.tool}": meta-tools are not expandable through ${MCP_LIST_TOOL_NAME}` }
    }
    if (!args.tool.startsWith(prefix)) {
      return { error: `"${args.tool}" is not an MCP tool (expected the "${prefix}" prefix) — call ${MCP_LIST_TOOL_NAME} without arguments for the catalog` }
    }
    if (!isAllowedServer(args.tool, prefix, servers)) {
      return { error: `"${args.tool}" belongs to server "${serverOfToolName(args.tool, prefix)}", which is not in the configured servers list` }
    }
    const gatedServer = serverOfToolName(args.tool, prefix)
    if (isServerDisabled(gatedServer, gate)) {
      const id = gate?.serverIds[gatedServer]
      return { error: `refusing to expand "${args.tool}": server "${gatedServer}" is disabled — it can be restored with "/mcp enable ${String(id)}"` }
    }
    const schema = schemas.find(candidate => candidate.name === args.tool)
    if (schema === undefined) {
      return { error: `unknown MCP tool "${args.tool}" — the server may have re-synced; call ${MCP_LIST_TOOL_NAME} to refresh` }
    }
    // On-demand expansion: the FULL description and schema, not truncated.
    return { tool: { name: schema.name, description: schema.description, parameters: schema.parameters } }
  }
  const { candidates, gatedAway } = collectCatalogCandidates(schemas, options, args, gate)
  // Model-explicit relevance search: a ranked SHORTLIST, self-describing
  // through ranked/total/note. The only path that consults a ranking.
  if (args.query !== undefined) {
    const pre = queryRankingFrom(args.query, args, options, gate, { candidates, gatedAway })
    if (pre.error !== undefined) return { error: pre.error }
    return buildRankedCatalog(args.query, candidates, options, ranking)
  }
  const serversOut = groupCatalogEntries(candidates, prefix)
  if (serversOut.length === 0) return emptyCatalogError(args, options, gate, gatedAway)
  return { servers: serversOut }
}

// ---- Dispatch (mcp_call, pure) ----

/** Structural slice of a resolvable tool: what dispatch actually consumes. */
export interface DispatchableTool<E> {
  /** Cooperative timeout budget declared by the tool, if any. */
  readonly timeoutMs?: number
  /** The tool body dispatch invokes. */
  execute(args: unknown, exec: E): Promise<unknown>
}

/**
 * The near-miss seam of the unknown-tool branch (seam C).
 *
 * `candidates` is deliberately cheap and SYNCHRONOUS — it is called on a path
 * the model is already reading an error on, and it must answer even when jev
 * is off, timing out, or broken. `rerank` is the optional async refinement
 * (production: the System One seam); `undefined`, a rejection, or an
 * unusable answer all mean "keep the lexical order", which is the behavior
 * the branch had before the seam existed.
 */
export interface DidYouMeanHook {
  /** Visible tool names a near-miss may point at, in the calling scope. */
  candidates(): readonly RankCandidate[]
  /** Optional async reorder; absent/undefined/throw ⇒ lexical order stands. */
  rerank?(tool: string, candidates: readonly RankCandidate[]): Promise<readonly string[] | undefined>
}

/** The near-miss pool cap — the same batch ceiling the jev seams use. */
export const DID_YOU_MEAN_POOL_LIMIT = RANK_CANDIDATE_LIMIT

/**
 * The visible tools a near-miss may point at: this scope's prefix-matching
 * MCP tools under the servers whitelist, minus the meta-tools and minus
 * disabled servers (dispatch would refuse those anyway, so naming one would
 * be advice the model cannot take).
 *
 * @param schemas - schemas visible to the calling agent.
 * @param options - adapter knobs (prefix/servers).
 * @param gate - live disabled-server snapshot (default: none disabled).
 * @returns the pool, in registry order.
 */
export function didYouMeanPool(
  schemas: readonly ToolSchema[],
  options: Pick<McpCommandOptions, 'prefix' | 'servers'>,
  gate?: ServerGateState,
): RankCandidate[] {
  const servers = options.servers ?? []
  const pool: RankCandidate[] = []
  for (const schema of schemas) {
    if (schema.name === MCP_LIST_TOOL_NAME || schema.name === MCP_CALL_TOOL_NAME) continue
    if (!schema.name.startsWith(options.prefix)) continue
    if (!isAllowedServer(schema.name, options.prefix, servers)) continue
    if (isServerDisabled(serverOfToolName(schema.name, options.prefix), gate)) continue
    pool.push({ name: schema.name, description: schema.description })
  }
  return pool
}

/**
 * The unknown-tool error value, with a did-you-mean suffix when the pool can
 * offer one.
 *
 * The base sentence is the pre-seam message, byte for byte — the suggestion is
 * strictly an addition, and it always names its own provenance (an unranked
 * lexical guess must not read like a ranked one). Every seam failure path
 * ends on that base sentence.
 *
 * @param tool - the unresolved tool name.
 * @param prefix - the configured MCP prefix (excluded from shared-token
 *   matching: every pool member carries it).
 * @param hook - the near-miss seam, if the caller wired one.
 * @returns the structured error value.
 */
async function unknownToolError(tool: string, prefix: string, hook: DidYouMeanHook | undefined): Promise<{ error: string }> {
  const base = `tool "${tool}" is not registered or not visible in this scope — call ${MCP_LIST_TOOL_NAME} to see the catalog`
  if (hook === undefined) return { error: base }
  let pool: readonly RankCandidate[]
  try {
    pool = hook.candidates()
  } catch {
    return { error: base }
  }
  let candidates: readonly string[]
  try {
    // The fold prefix is excluded from the shared-token test: every candidate
    // carries it, so it is not evidence of a near-miss.
    candidates = didYouMeanCandidates(
      tool,
      pool.map(entry => entry.name),
      DID_YOU_MEAN_POOL_LIMIT,
      tokenize(prefix),
    ).map(entry => entry.name)
  } catch {
    return { error: base }
  }
  if (candidates.length === 0) return { error: base }
  let source: DidYouMeanSource = 'lexical'
  // More than one near-miss is the only case where ranking can add anything;
  // a single lexical hit needs no remote call at all.
  if (candidates.length > 1 && hook.rerank !== undefined) {
    try {
      const order = await hook.rerank(tool, pool.filter(entry => candidates.includes(entry.name)))
      // An answer that names nothing we asked about is not an opinion: the
      // lexical order and its label stand.
      const known = order === undefined ? [] : order.filter(name => candidates.includes(name))
      if (known.length > 0) {
        candidates = mergeNameOrder(candidates, known)
        source = 'jev'
      }
    } catch {
      // fail-open: the lexical order stands
    }
  }
  return { error: base + didYouMeanMessage(candidates.slice(0, DID_YOU_MEAN_LIMIT), source) }
}

/**
 * Dispatch one `mcp_call` to the resolved child tool.
 *
 * Validation: `tool` must be a non-empty string matching the configured
 * prefix, must not name a meta-tool, must belong to a whitelisted server
 * (when `servers` is non-empty), and must resolve through `resolve`
 * (scope-aware — a restricted-away tool does not resolve, so whitelists are
 * respected naturally). Non-MCP tools are REFUSED outright: dispatching them
 * here would bypass their own pre-execute pipeline (guards, approvals).
 *
 * Execution: `definition.execute(args.arguments ?? {}, exec)` with the
 * meta-tool's own run context passed through verbatim — the official MCP
 * executor consumes `exec.signal` (per-request abort) and `exec.agent`
 * (model-route resolution for image admission), both carried by that same
 * context object.
 *
 * Timeout: no timer is raced for the official mcp-client tools — their
 * executor already self-times every MCP request (`tools/call` is sent with
 * `timeout: toolCallTimeoutMs`, verified in the upstream bridge source), and
 * they never declare `timeoutMs`. Only a definition that DECLARED
 * `timeoutMs` gets a raced deadline, because calling `definition.execute()`
 * directly bypasses the registry's timeout policy wrapper.
 *
 * Errors never throw out of dispatch: a child rejection (or raced timeout)
 * is wrapped into a structured `{ error }` the model can correct and retry.
 *
 * The unknown-tool branch additionally offers near-misses (seam C): a lexical
 * prefilter over the scope's visible tools always answers, and an optional
 * async rerank (production: System One) can reorder it. The base error text
 * is unchanged, so this stays a pure addition to the message.
 *
 * @param args - raw model arguments (`{ tool, arguments? }`, validated here).
 * @param prefix - the configured MCP prefix.
 * @param resolve - scope-aware tool resolver (production: `ctx.tools.get`).
 * @param exec - the meta-tool's run context, forwarded to the child.
 * @param servers - server-name whitelist (default: no filtering).
 * @param gate - live disabled-server snapshot (default: none disabled). The
 *   disabled branch sits after the prefix/whitelist validation: a disabled
 *   server's tools are refused with an explicit `/mcp enable <id>` hint
 *   before the child is ever resolved.
 * @param didYouMean - the near-miss seam for the unknown-tool branch
 *   (default: none — the pre-seam message, unchanged).
 * @returns the child's resolved value verbatim, or a structured error.
 */
export async function dispatchMcpCall<E>(
  args: unknown,
  prefix: string,
  resolve: (name: string) => DispatchableTool<E> | undefined,
  exec: E,
  servers: readonly string[] = [],
  gate?: ServerGateState,
  didYouMean?: DidYouMeanHook,
): Promise<unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { error: `${MCP_CALL_TOOL_NAME} expects an object { "tool": string, "arguments"?: object }` }
  }
  const raw = args as Record<string, unknown>
  const tool = raw.tool
  if (typeof tool !== 'string' || tool === '') {
    return { error: `${MCP_CALL_TOOL_NAME} requires a string "tool" — discover names with ${MCP_LIST_TOOL_NAME}` }
  }
  if (!tool.startsWith(prefix)) {
    return { error: `refusing to call "${tool}": ${MCP_CALL_TOOL_NAME} dispatches only tools named with the "${prefix}" prefix` }
  }
  if (tool === MCP_LIST_TOOL_NAME || tool === MCP_CALL_TOOL_NAME) {
    return { error: `refusing to call "${tool}": meta-tools are not dispatchable through ${MCP_CALL_TOOL_NAME}` }
  }
  if (!isAllowedServer(tool, prefix, servers)) {
    return { error: `refusing to call "${tool}": server "${serverOfToolName(tool, prefix)}" is not in the configured servers list` }
  }
  const gatedServer = serverOfToolName(tool, prefix)
  if (isServerDisabled(gatedServer, gate)) {
    const id = gate?.serverIds[gatedServer]
    return { error: `refusing to call "${tool}": server "${gatedServer}" is disabled — ask the operator to run "/mcp enable ${String(id)}" to restore it` }
  }
  const definition = resolve(tool)
  if (definition === undefined) {
    return unknownToolError(tool, prefix, didYouMean)
  }
  try {
    // `?? {}` lets a missing/null arguments object reach the server, which
    // then produces its own "missing required param" error to learn from.
    const toolArgs = raw.arguments ?? {}
    if (definition.timeoutMs === undefined) {
      return await definition.execute(toolArgs, exec)
    }
    return await raceToolTimeout(definition, definition.timeoutMs, toolArgs, exec)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { error: `MCP tool "${tool}" failed: ${message}` }
  }
}

/** Race one declared-timeout tool body against its own budget. */
async function raceToolTimeout<E>(
  definition: DispatchableTool<E>,
  timeoutMs: number,
  args: unknown,
  exec: E,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      definition.execute(args, exec),
      new Promise<never>((_, reject) => {
        // Cooperative, like the registry's own timeout policy: the losing
        // promise keeps running (same-process code cannot be hard-killed),
        // the caller just stops waiting for it.
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

// ---- /mcp command (pure rendering) ----

/** Knobs shared by every /mcp renderer — plain data, no Cordis. */
export interface McpCommandOptions {
  /** Tool-name prefix identifying MCP tools. */
  prefix: string
  /** Name patterns kept native in the prompt ("*" wildcard). */
  keep: readonly string[]
  /** Server-name whitelist; empty or omitted admits every server. */
  servers?: readonly string[]
  /** Max chars per tool description in rendered listings. */
  descriptionLimit: number
  /**
   * Live-resolved gate snapshot at invocation time (undefined = no gate store
   * is available, so ids/toggles are absent from all views and everything
   * renders enabled). A snapshot per invocation keeps these renderers pure
   * and never stale within one command execution.
   */
  gate?: ServerGateState
  /**
   * Live server names left WITHOUT a stable id because the 1..99 space was
   * full when they appeared (production:
   * {@link ServerIdAllocation.unassigned}). Views — not an erroring toggle —
   * surface that fact, since a server without an id cannot be targeted by
   * one in the first place.
   */
  unassignedServers?: readonly string[]
  /**
   * The seven System One settings as plain data (production: the live
   * volatile config refs, resolved per invocation). Absent ⇒ the views stay
   * byte-identical to the pre-jev plugin — a caller that does not wire the
   * decision support never sees a jev line.
   */
  jev?: McpJevOptions
  /**
   * Recorded usage counters for the views that talk about the suggestion
   * cadence (production: the usage mirror). Absent ⇒ those views report "no
   * usage recorded yet" instead of a number.
   */
  usage?: McpUsageOptions
}

/** The seven jev settings, flattened for display. */
export interface McpJevOptions {
  readonly jevEnabled: boolean
  readonly jevBackend: string
  readonly jevModel: string
  readonly jevTimeoutMs: number
  readonly jevSecretFile: string
  readonly jevLayaFallback: boolean
  readonly jevLayaUrl: string
}

/** Recorded-usage counters, flattened for display. */
export interface McpUsageOptions {
  /** Dispatches recorded across every tool. */
  readonly totalCalls: number
  /** Tools carrying at least one recorded call. */
  readonly toolCount: number
}

/** Usage text returned for unparseable /mcp invocations. */
export const MCP_COMMAND_USAGE = [
  'Usage: /mcp [list [server|tool] | config | suggest | disable <id> | enable <id>]',
  '',
  '/mcp               tree of MCP servers and tools, plus folding health',
  '/mcp list          same as /mcp',
  '/mcp list <name>   details for one server (its full tool list), or for one',
  '                   tool: full description + complete input schema (<name> is a',
  '                   server name or a full registered tool name)',
  '/mcp config        effective adapter configuration with per-pattern and',
  '                   per-server tool matches (read-only)',
  '/mcp suggest       which folded tools recorded usage says are worth keeping',
  '                   resident in every prompt (read-only; changes nothing)',
  '/mcp disable <id>  fold one server\'s tools out of every prompt until it is',
  '                   enabled again (<id> is the stable number shown by "/mcp";',
  '                   keep and servers exemptions included)',
  '/mcp enable <id>   restore a disabled server under the same stable id',
].join('\n')

/** One parsed /mcp invocation. */
export type ParsedMcpCommandInput =
  | { form: 'overview' }
  | { form: 'detail'; name: string }
  | { form: 'config' }
  | { form: 'suggest' }
  | { form: 'disable'; id: number }
  | { form: 'enable'; id: number }
  | { form: 'usage' }

/** Parse one positive integer token (`1`..); anything else is undefined. */
function parsePositiveInt(token: string): number | undefined {
  return /^[1-9][0-9]*$/.test(token) ? Number(token) : undefined
}

/**
 * Parse one /mcp raw input into its form. `''` and `'list'` are the tree
 * overview; `'list <name>'` is a server/tool detail; `'config'` shows the
 * effective configuration; `'suggest'` shows the current keep suggestions;
 * `'disable <n>'` / `'enable <n>'` are whole-server toggles (n is the stable id
 * shown by `/mcp`, so a bare `0` or non-numeric token is already usage).
 * Everything else parses to the usage error.
 * @param rawInput - exact text following the command name.
 * @returns the normalized command form.
 */
export function parseMcpCommandInput(rawInput: string): ParsedMcpCommandInput {
  const parts = rawInput.trim().split(/\s+/)
  switch (parts[0]) {
    case '':
      return { form: 'overview' }
    case 'list':
      if (parts.length === 1) return { form: 'overview' }
      if (parts.length === 2) return { form: 'detail', name: parts[1] }
      return { form: 'usage' }
    case 'config':
      return parts.length === 1 ? { form: 'config' } : { form: 'usage' }
    case 'suggest':
      return parts.length === 1 ? { form: 'suggest' } : { form: 'usage' }
    case 'disable':
    case 'enable': {
      const id = parts.length === 2 ? parsePositiveInt(parts[1]) : undefined
      return id === undefined ? { form: 'usage' } : { form: parts[0] as 'disable' | 'enable', id }
    }
    default:
      return { form: 'usage' }
  }
}

/** The visible-schemas candidate set every /mcp view draws from: this view's
 * prefix-matching MCP tools — never the meta-tools themselves, and never
 * tools outside the servers whitelist (consistent with fold/catalog/dispatch).
 */
function mcpCommandCandidates(
  schemas: readonly ToolSchema[],
  options: Pick<McpCommandOptions, 'prefix' | 'servers'>,
): ToolSchema[] {
  const servers = options.servers ?? []
  return schemas.filter(schema =>
    schema.name !== MCP_LIST_TOOL_NAME
    && schema.name !== MCP_CALL_TOOL_NAME
    && schema.name.startsWith(options.prefix)
    && isAllowedServer(schema.name, options.prefix, servers),
  )
}

/**
 * Distinct server names among one view's candidates, in first-seen order —
 * the live set stable ids are allocated against.
 */
export function liveServerNames(
  schemas: readonly ToolSchema[],
  options: Pick<McpCommandOptions, 'prefix' | 'servers'>,
): string[] {
  const seen = new Set<string>()
  const names: string[] = []
  for (const schema of mcpCommandCandidates(schemas, options)) {
    const server = serverOfToolName(schema.name, options.prefix)
    if (server === '' || seen.has(server)) continue
    seen.add(server)
    names.push(server)
  }
  return names
}

/**
 * Whether the host's assemble waterfall carries tool declarations — the fold
 * seam. `'presentation'`: the waterfall sees `tools` (hosts up to 0.2.1-rc.x)
 * and folding rewrites them. `'provider-owned'`: the host appends provider-
 * collected declarations after the waterfall (dsh ≥ 0.2.2-rc.1) — folding is
 * structurally unavailable. `'unknown'`: no assembly observed yet this
 * process; views keep the historical (folding-capable) rendering until the
 * first waterfall observation settles the question.
 */
export type FoldCarrier = 'unknown' | 'presentation' | 'provider-owned'

/** Four-state folding health of the /mcp overview footer. */
export type McpFoldingHealth =
  | { state: 'folding'; folded: number; kept: number; schemaChars: number }
  | { state: 'fail-open' }
  | { state: 'idle'; matched: number }
  | { state: 'unavailable' }

/** Which tools count toward which health bucket. */
export interface McpHealthStats {
  /** Prefix-matching tools whose schema was folded out of the prompt. */
  folded: ToolSchema[]
  /**
   * Prefix-matching tools that stay native despite matching the prefix —
   * exempted either by a keep pattern or by the servers whitelist decision.
   */
  kept: ToolSchema[]
}

/**
 * Partition one scope's schemas into folded vs kept MCP tools and measure
 * how many schema characters leave the prompt. Mirrors {@link shouldFold}
 * exactly; the meta-tools themselves are never counted.
 *
 * Health semantics follow the waterfall: folding counts as ACTIVE only when
 * the meta-tools are live AND at least one tool actually folds. Live but
 * nothing to fold is the idle state; not-live is fail-open. On a
 * provider-owned host (dsh ≥ 0.2.2-rc.1, `foldCarrier` `'provider-owned'`)
 * the waterfall cannot fold anything — the honest reading is UNAVAILABLE,
 * never an ACTIVE count computed from schemas the host will not rewrite.
 *
 * @param schemas - schemas visible to the receiving agent.
 * @param options - adapter knobs (prefix/keep/servers) plus the live gate
 *   snapshot (`gate`) when a gate store is available.
 * @param metaToolsLive - whether both meta-tools resolve to this plugin's
 *   definitions in the receiving agent's scope.
 * @param foldCarrier - the host's fold-seam posture (default `'unknown'`:
 *   keep the historical rendering until an assembly settles it).
 * @returns the folding health plus the partition behind it.
 */
export function collectMcpHealth(
  schemas: readonly ToolSchema[],
  options: McpCommandOptions,
  metaToolsLive: boolean,
  foldCarrier: FoldCarrier = 'unknown',
): { stats: McpHealthStats; health: McpFoldingHealth } {
  if (!metaToolsLive) return { stats: { folded: [], kept: [] }, health: { state: 'fail-open' } }
  if (foldCarrier === 'provider-owned') return { stats: { folded: [], kept: [] }, health: { state: 'unavailable' } }
  const servers = options.servers ?? []
  const folded: ToolSchema[] = []
  const kept: ToolSchema[] = []
  let matched = 0
  for (const schema of schemas) {
    if (schema.name === MCP_LIST_TOOL_NAME || schema.name === MCP_CALL_TOOL_NAME) continue
    if (!schema.name.startsWith(options.prefix)) continue
    matched += 1
    if (shouldFold(schema.name, options.prefix, options.keep, servers, options.gate)) folded.push(schema)
    else kept.push(schema)
  }
  if (folded.length === 0) return { stats: { folded, kept }, health: { state: 'idle', matched } }
  // Schema weight removed from the standing prompt: JSON size of every folded
  // tool's parameters object. Chars, deliberately NOT tokens.
  const schemaChars = folded.reduce(
    (sum, schema) => sum + (schema.parameters === undefined ? 0 : JSON.stringify(schema.parameters).length),
    0,
  )
  return { stats: { folded, kept }, health: { state: 'folding', folded: folded.length, kept: kept.length, schemaChars } }
}

/**
 * Render the overview footer line for one health reading. Exactly one of:
 * `meta-tools: ... live · folding ACTIVE — folded N, kept M · ~X chars of
 * schema out of prompt`, the fail-open notice, or the nothing-to-fold notice.
 * @param health - the collected health reading.
 * @returns the single footer line.
 */
export function renderMcpHealthLine(health: McpFoldingHealth): string {
  switch (health.state) {
    case 'folding':
      return `meta-tools: ${MCP_LIST_TOOL_NAME}/${MCP_CALL_TOOL_NAME} live · folding ACTIVE`
        + ` — folded ${health.folded}, kept ${health.kept}`
          + ` · ~${health.schemaChars} chars of schema out of prompt`
    case 'fail-open':
      return 'folding INACTIVE (fail-open) — full schemas are passing through'
    case 'unavailable':
      return `folding UNAVAILABLE — this host keeps tool declarations provider-owned (dsh >= 0.2.2-rc.1); ` +
        `${MCP_LIST_TOOL_NAME}/${MCP_CALL_TOOL_NAME} keep working, full schemas are passing through`
    case 'idle':
      return health.matched > 0
        ? `folding INACTIVE (nothing folded) — ${health.matched} matching tool(s) stay native via keep/servers exemptions`
        : `folding INACTIVE (nothing folded) — no MCP tools match the configured prefix`
  }
}

/** One server group in the /mcp views. */
export interface McpServerGroup {
  server: string
  schemas: ToolSchema[]
}

/**
 * Header line of one server group in the tree views. Without a gate snapshot
 * the line is the plain legacy form (`name (n)`); with one, every group is
 * prefixed by its stable id — `[1] fs (4)` — and a DISABLED group renders as
 * `[2] gh ⏸ disabled — hides 3 tool(s)` and lists no tools at all.
 */
export function renderServerGroupHeader(
  group: Pick<McpServerGroup, 'server' | 'schemas'>,
  gate?: ServerGateState,
): string {
  if (gate === undefined) return `${group.server} (${group.schemas.length})`
  const id = gate.serverIds[group.server]
  const label = `[${id === undefined ? '-' : String(id)}] ${group.server}`
  if (isServerDisabled(group.server, gate)) {
    return `${label} ⏸ disabled — hides ${group.schemas.length} tool(s)`
  }
  return `${label} (${group.schemas.length})`
}

/**
 * Group one scope's candidate schemas by server, first-seen order — the same
 * filtering contract as the `mcp_list` catalog loop.
 * @param schemas - schemas visible to the receiving agent.
 * @param options - adapter knobs (prefix/servers).
 * @returns server groups in first-seen order.
 */
export function groupSchemasByServer(
  schemas: readonly ToolSchema[],
  options: Pick<McpCommandOptions, 'prefix' | 'servers'>,
): McpServerGroup[] {
  const groups: McpServerGroup[] = []
  for (const schema of mcpCommandCandidates(schemas, options)) {
    const server = serverOfToolName(schema.name, options.prefix)
    let group = groups.find(entry => entry.server === server)
    if (group === undefined) {
      group = { server, schemas: [] }
      groups.push(group)
    }
    group.schemas.push(schema)
  }
  return groups
}

/**
 * Cap rendered /mcp output so a giant deployment cannot flood the transcript.
 * At most `limit` lines survive; the last becomes a truncation notice naming
 * the narrowing subcommand.
 * @param text - the rendered multi-line output.
 * @param limit - max output lines (default {@link MCP_OUTPUT_LINE_LIMIT}).
 * @returns the capped text (identical when already within the limit).
 */
export function capRenderedLines(text: string, limit: number = MCP_OUTPUT_LINE_LIMIT): string {
  const lines = text.split('\n')
  if (lines.length <= limit) return text
  const dropped = lines.length - limit + 1
  return `${lines.slice(0, limit - 1).join('\n')}\n… output truncated at ${limit} lines (${dropped} dropped) — narrow with "/mcp list <server>"`
}

/**
 * The one-line id-exhaustion notice for /mcp views. `undefined` while the
 * stable id space has room. This is where the 99-cap promise lands: a server
 * beyond the cap never gets an id, so no toggle could ever target it — the
 * views say so explicitly instead of pretending otherwise.
 * @param unassigned - live servers observed without an assignable id.
 * @returns the notice line, or nothing when the space is not exhausted.
 */
export function renderIdCapNotice(unassigned?: readonly string[]): string | undefined {
  if (unassigned === undefined || unassigned.length === 0) return undefined
  return `id space exhausted (${MCP_SERVER_ID_LIMIT}/${MCP_SERVER_ID_LIMIT}): `
    + `${unassigned.length} server(s) beyond the cap cannot be gated`
}

/**
 * Render the `/mcp` / `/mcp list` tree overview: one block per server with
 * each tool's name and truncated description (disabled servers show only a
 * `⏸ disabled` header line — their tools are hidden), closed by the
 * folding-health footer line. Servers beyond the id cap carry a marker on
 * their group header, and full exhaustion appends an explicit notice after
 * the footer. Output is line-capped defensively.
 * @param schemas - schemas visible to the receiving agent.
 * @param options - adapter knobs (prefix/keep/servers/descriptionLimit/gate/
 *   unassignedServers).
 * @param metaToolsLive - whether both meta-tools are live in that scope.
 * @param foldCarrier - the host's fold-seam posture (default `'unknown'`).
 * @returns the complete overview text.
 */
export function renderMcpOverview(
  schemas: readonly ToolSchema[],
  options: McpCommandOptions,
  metaToolsLive: boolean,
  foldCarrier: FoldCarrier = 'unknown',
): string {
  const groups = groupSchemasByServer(schemas, options)
  const total = groups.reduce((sum, group) => sum + group.schemas.length, 0)
  const lines = [`MCP servers/tools — ${total} tool(s) across ${groups.length} server(s)`]
  for (const group of groups) {
    const header = renderServerGroupHeader(group, options.gate)
    lines.push('', options.unassignedServers?.includes(group.server)
      ? `${header} — beyond the id cap`
      : header)
    if (isServerDisabled(group.server, options.gate)) continue
    group.schemas.forEach((schema, index) => {
      const connector = index === group.schemas.length - 1 ? '└─' : '├─'
      const description = truncateDescription(schema.description, Math.min(options.descriptionLimit, TREE_DESCRIPTION_LIMIT))
      lines.push(`${connector} ${schema.name}${description === '' ? '' : ` — ${description}`}`)
    })
  }
  lines.push('', renderMcpHealthLine(collectMcpHealth(schemas, options, metaToolsLive, foldCarrier).health))
  const idCapNotice = renderIdCapNotice(options.unassignedServers)
  if (idCapNotice !== undefined) lines.push(idCapNotice)
  return capRenderedLines(lines.join('\n'))
}

/** One resolved `/mcp list <name>` target. */
export type McpDetailTarget =
  | { kind: 'server'; server: string; schemas: ToolSchema[] }
  | { kind: 'tool'; schema: ToolSchema }

/**
 * Resolve `<name>` against one scope's candidates: a server segment first
 * (all of its tools), then an exact registered tool name.
 * @param name - server name or full registered tool name.
 * @param schemas - schemas visible to the receiving agent.
 * @param options - adapter knobs (prefix/servers).
 * @returns the resolved target, or undefined when nothing matches.
 */
export function resolveMcpDetailTarget(
  name: string,
  schemas: readonly ToolSchema[],
  options: Pick<McpCommandOptions, 'prefix' | 'servers'>,
): McpDetailTarget | undefined {
  const candidates = mcpCommandCandidates(schemas, options)
  const serverSchemas = candidates.filter(schema => serverOfToolName(schema.name, options.prefix) === name)
  if (serverSchemas.length > 0) return { kind: 'server', server: name, schemas: serverSchemas }
  const exact = candidates.find(schema => schema.name === name)
  return exact === undefined ? undefined : { kind: 'tool', schema: exact }
}

/** Outcome of rendering `/mcp list <name>`; `unknown` maps to an error result. */
export interface McpDetailView {
  outcome: 'server' | 'tool' | 'unknown'
  text: string
}

/**
 * Render `/mcp list <name>`: for a server, its full tool list (names +
 * truncated descriptions); for a single tool, the FULL untruncated
 * description plus the complete input schema. Unknown names produce a
 * descriptive miss rather than generic usage. Human inspection is never
 * gated, but a target belonging to a disabled server says so — with its
 * `/mcp enable <id>` hint.
 * @param name - the requested server or tool name.
 * @param schemas - schemas visible to the receiving agent.
 * @param options - adapter knobs (prefix/keep/servers/descriptionLimit/gate).
 * @returns the rendered view.
 */
export function renderMcpDetail(
  name: string,
  schemas: readonly ToolSchema[],
  options: McpCommandOptions,
): McpDetailView {
  const target = resolveMcpDetailTarget(name, schemas, options)
  if (target === undefined) {
    return {
      outcome: 'unknown',
      text: `no MCP server or tool matches "${name}" in this scope — run "/mcp" for the current tree`,
    }
  }
  if (target.kind === 'server') {
    const lines = [`server "${target.server}" — ${target.schemas.length} tool(s)`]
    if (isServerDisabled(target.server, options.gate)) {
      const id = options.gate?.serverIds[target.server]
      lines.push(`⏸ this server is disabled — its tools are folded out of every prompt; restore with "/mcp enable ${String(id)}"`)
    }
    target.schemas.forEach((schema, index) => {
      const connector = index === target.schemas.length - 1 ? '└─' : '├─'
      const description = truncateDescription(schema.description, Math.min(options.descriptionLimit, TREE_DESCRIPTION_LIMIT))
      lines.push(`${connector} ${schema.name}${description === '' ? '' : ` — ${description}`}`)
    })
    return { outcome: 'server', text: capRenderedLines(lines.join('\n')) }
  }
  const server = serverOfToolName(target.schema.name, options.prefix)
  const parameters = target.schema.parameters === undefined
    ? '(none)'
    : JSON.stringify(target.schema.parameters, null, 2)
  let text = `${target.schema.name} (server: ${server})\n\n${target.schema.description}\n\ninputSchema:\n${parameters}`
  if (isServerDisabled(server, options.gate)) {
    const id = options.gate?.serverIds[server]
    text += `\n\nnote: server "${server}" is disabled — restore it with "/mcp enable ${String(id)}"`
  }
  return { outcome: 'tool', text: capRenderedLines(text) }
}

/**
 * Render the keep-suggestion view (`/mcp suggest`): the current batch of
 * System One verdicts about which FOLDED tools earned a permanent place in
 * every prompt, each with its probability, the usage evidence behind it, and
 * the exact `keep` pattern the operator would write.
 *
 * Strictly a DISPLAY (red line ③): nothing here writes keep, prefix or the
 * gate — the operator decides, one settings-page edit, with the same manual
 * authority they have over every other knob.
 *
 * Every state is explained rather than blank: jev off, jev on with no batch
 * yet, and jev on with rows. Output is line-capped defensively.
 *
 * @param suggestions - the current batch (production: suggestions.json).
 * @param options - adapter knobs; `jev.jevEnabled` and `usage` are read.
 * @returns the rendered view.
 */
export function renderMcpSuggest(
  suggestions: readonly SuggestionRecord[],
  options: Pick<McpCommandOptions, 'jev' | 'usage'>,
): string {
  const totalCalls = options.usage?.totalCalls ?? 0
  const toolCount = options.usage?.toolCount ?? 0
  const enabled = options.jev?.jevEnabled === true
  const lines = ['keep suggestions — System One verdicts on folded tools (read-only)']
  if (!enabled) {
    lines.push(
      '',
      'decision support is OFF — set jevEnabled = true in the mcp-adapter settings to collect suggestions.',
      'usage is still being recorded, so the first batch can run as soon as it is turned on.',
    )
  }
  if (suggestions.length === 0) {
    lines.push(
      '',
      `no suggestions yet — ${totalCalls} call(s) recorded, threshold is ${SUGGEST_BATCH_EVERY}`,
      enabled
        ? `a batch runs every ${SUGGEST_BATCH_EVERY} calls over the folded tools that were actually used`
        : 'usage keeps accumulating while the switch is off',
    )
  } else {
    const rows = [...suggestions].sort(
      (left, right) => right.probability - left.probability || left.tool.localeCompare(right.tool),
    )
    const newest = rows.reduce((latest, row) => (row._at > latest ? row._at : latest), '')
    lines.push('', `${rows.length} suggestion(s) from the last batch${newest === '' ? '' : ` (${newest})`}`)
    for (const row of rows) {
      lines.push(
        '',
        row.tool,
        `  p=${row.probability.toFixed(2)} (${row.band})${row.basis === '' ? '' : ` — ${row.basis}`}`,
        `  to keep it resident: ${keepSuggestionFragment(row.tool)}`,
      )
    }
    lines.push(
      '',
      'bands: adopt = worth keeping resident, record = marginal, fallback = keep it folded.',
      'display only — nothing was written to keep, prefix, or the server gate.',
    )
  }
  lines.push('', `usage: ${totalCalls} call(s) across ${toolCount} tool(s); batch cadence ${SUGGEST_BATCH_EVERY} calls`)
  return capRenderedLines(lines.join('\n'))
}

/**
 * Render the effective configuration with each knob's hitting tools:
 * which names match the prefix, what each keep pattern holds back, and what
 * each whitelisted server contributes. Read-only inventory, no mutations.
 * Tools of disabled servers stay LISTED but carry a `⏸` marker — views
 * inform, they never hide.
 * @param schemas - schemas visible to the receiving agent.
 * @param options - adapter knobs (prefix/keep/servers/descriptionLimit/gate/
 *   unassignedServers).
 * @returns the rendered configuration view.
 */
export function renderMcpConfig(schemas: readonly ToolSchema[], options: McpCommandOptions): string {
  const candidates = mcpCommandCandidates(schemas, options)
  const servers = options.servers ?? []
  // Inventory completeness over gating: mark gate-held tools instead of
  // dropping them (the human inspection surface is never gated).
  const annotateDisabled = (name: string): string =>
    options.gate !== undefined && isServerDisabled(serverOfToolName(name, options.prefix), options.gate)
      ? `${name} ⏸`
      : name
  const lines = [
    `mcp-adapter configuration (read-only)`,
    '',
    `prefix            ${JSON.stringify(options.prefix)} — matches ${candidates.length} tool(s) in this scope`,
    `descriptionLimit  ${options.descriptionLimit}`,
    '',
    `keep patterns (kept native in the prompt): ${options.keep.length}`,
  ]
  if (options.keep.length === 0) {
    lines.push('  (empty — no tool is held back by name)')
  }
  for (const pattern of options.keep) {
    const hits = candidates.filter(schema => matchesKeep(schema.name, [pattern]))
    lines.push(
      `  - ${pattern}`,
      hits.length === 0 ? '      (no matching tools)' : `      matches: ${hits.map(schema => annotateDisabled(schema.name)).join(', ')}`,
    )
  }
  lines.push('', `servers whitelist (fold/catalog/dispatch boundary): ${servers.length}`)
  if (servers.length === 0) {
    lines.push('  (empty — no filtering; every prefix-matching server folds)')
  }
  for (const server of servers) {
    const hits = candidates.filter(schema => serverOfToolName(schema.name, options.prefix) === server)
    lines.push(
      `  - ${server}`,
      hits.length === 0 ? '      (no matching tools)' : `      tools: ${hits.map(schema => annotateDisabled(schema.name)).join(', ')}`,
    )
  }
  // Persistent gate inventory — only meaningful with a live gate-backed
  // snapshot, so absent snapshots keep the legacy output untouched.
  if (options.gate !== undefined) {
    const mapped = Object.entries(options.gate.serverIds).sort((left, right) => left[1] - right[1])
    lines.push('', 'persistent enable/disable (stable ids; survives restarts):')
    if (mapped.length === 0) {
      lines.push('  (no servers observed yet — ids appear the first time "/mcp" sees them)')
    }
    for (const [server, id] of mapped) {
      lines.push(isServerDisabled(server, options.gate)
        ? `  - [${id}] ${server} ⏸ disabled`
        : `  - [${id}] ${server}`)
    }
    const idCapNotice = renderIdCapNotice(options.unassignedServers)
    if (idCapNotice !== undefined) lines.push('', idCapNotice)
  }
  // System One decision support — only rendered when the caller wired it, so
  // a pre-jev view stays byte-identical.
  if (options.jev !== undefined) {
    const jev = options.jev
    lines.push(
      '',
      'System One decision support (hot-reloads from the settings page; every value is read per use):',
      `  jevEnabled        ${jev.jevEnabled}${jev.jevEnabled ? '' : '   (off = no decision calls at all)'}`,
      `  jevBackend        ${jev.jevBackend}`,
      `  jevModel          ${jev.jevModel === '' ? '(backend default)' : jev.jevModel}`,
      `  jevTimeoutMs      ${jev.jevTimeoutMs}`,
      `  jevSecretFile     ${jev.jevSecretFile === '' ? '(none)' : jev.jevSecretFile}`,
      `  jevLayaFallback   ${jev.jevLayaFallback}`,
      `  jevLayaUrl        ${jev.jevLayaUrl === '' ? '(default)' : jev.jevLayaUrl}`,
    )
    if (options.usage !== undefined) {
      lines.push(
        `  recorded usage    ${options.usage.totalCalls} call(s) across ${options.usage.toolCount} tool(s)`,
        `                    (keep-suggestion batches run every ${SUGGEST_BATCH_EVERY} calls — "/mcp suggest")`,
      )
    }
  }
  return capRenderedLines(lines.join('\n'))
}

/** Plain-data view one /mcp handler execution reads; production wiring fills
 * it from the receiving agent's scope before calling {@link executeMcpCommand}.
 */
export interface McpCommandView {
  /** Exact text following the command name. */
  rawInput: string
  /** Schemas visible to the receiving agent (`visibleSchemas(ctx.tools, scope)`). */
  schemas: readonly ToolSchema[]
  /** Effective adapter knobs plus the invocation-time gate snapshot (`gate`). */
  config: McpCommandOptions
  /** Whether both meta-tools resolve to this plugin's definitions there. */
  metaToolsLive: boolean
  /**
   * The host's fold-seam posture observed by the assemble waterfall this
   * process (production: the apply-time latch; default `'unknown'` keeps the
   * historical folding-capable rendering until the first assembly settles
   * it). A tools-less presentation means the host appends provider-owned
   * declarations after the waterfall (dsh >= 0.2.2-rc.1): the overview
   * footer reports UNAVAILABLE rather than counting folds that never happen.
   */
  foldCarrier?: FoldCarrier
  /**
   * Gate snapshot resolved when the invocation started; `undefined` means no
   * gate store is available in this process (stable ids and toggles are
   * unavailable; views degrade to enabled-everything).
   */
  gate?: ServerGateState
  /**
   * Persist one complete next registry (production: an atomic write of the
   * plugin's gate.json document). Absent ⇒ /mcp disable/enable answers with
   * an explanatory error instead of silently dropping the intent.
   */
  writeGate?: (next: ServerIdRegistry) => Promise<void>
  /**
   * Cancellation signal owned by the dispatching UI request (production:
   * `invocation.signal`). Only the WAIT rides it: an aborted toggle answers
   * immediately that the outcome is unconfirmed while the write still
   * finishes in the background — same-process code cannot hard-kill it.
   */
  signal?: AbortSignal
  /**
   * The current keep-suggestion batch for `/mcp suggest` (production: read
   * from `<gate dir>/suggestions.json` at invocation time). Absent ⇒ the view
   * reports "no suggestions yet", which is also what a missing or unreadable
   * document means.
   */
  suggestions?: readonly SuggestionRecord[]
}

/** CommandResult-compatible outcome (platform shape: success may omit text). */
export interface McpCommandOutcome {
  kind: 'success' | 'error'
  text: string
}

/**
 * Execute one /mcp invocation over plain data. Read forms stay side-effect-
 * free except for stable-id bookkeeping: any form that displays ids ensures
 * every newly observed server has one and persists fresh assignments through
 * `writeGate` (best-effort — a failed persistence still renders, ids merely
 * reallocate identically next time). The mutating forms validate their target
 * against the LIVE server set, then persist one combined write (allocations +
 * toggle); every failure surfaces as a structured `{ kind: 'error', text }`
 * outcome, never a throw.
 *
 * @param view - the invocation's resolved inputs.
 * @returns a platform-shaped command outcome.
 */
export async function executeMcpCommand(view: McpCommandView): Promise<McpCommandOutcome> {
  const parsed = parseMcpCommandInput(view.rawInput)
  const { config } = view

  // Toggle-free fast path: usage needs neither ids nor persistence.
  if (parsed.form === 'usage') return { kind: 'error', text: MCP_COMMAND_USAGE }

  // Stable-id observation point: whatever this invocation can see gets its
  // persistent id now (only when gating is actually wired). Failures keep the
  // local assignment for this render and simply re-run deterministically.
  // Servers that fit no free id travel with the view instead — the views
  // label the exhausted cap, since a toggle cannot target an idless server.
  let effectiveView: McpCommandView = view
  let registry: ServerIdRegistry | undefined
  if (view.gate !== undefined && view.writeGate !== undefined) {
    const allocation = allocateMissingServerIds(view.gate, liveServerNames(view.schemas, config))
    registry = allocation.registry
    if (allocation.added.length > 0) {
      try {
        // The allocation write races the invocation signal like a toggle
        // write: an aborted caller stops waiting while the background write
        // still lands (re-allocation is deterministic anyway).
        await raceWriteAck(view.writeGate(registry), view.signal)
      } catch {
        // Persistence failures must not block a status query.
      }
    }
    effectiveView = {
      ...view,
      config: { ...config, gate: registry, unassignedServers: allocation.unassigned },
    }
  }
  switch (parsed.form) {
    case 'overview':
      return { kind: 'success', text: renderMcpOverview(effectiveView.schemas, effectiveView.config, effectiveView.metaToolsLive, view.foldCarrier) }
    case 'detail': {
      const rendered = renderMcpDetail(parsed.name, effectiveView.schemas, effectiveView.config)
      return { kind: rendered.outcome === 'unknown' ? 'error' : 'success', text: rendered.text }
    }
    case 'config':
      return { kind: 'success', text: renderMcpConfig(effectiveView.schemas, effectiveView.config) }
    case 'suggest':
      return { kind: 'success', text: renderMcpSuggest(effectiveView.suggestions ?? [], effectiveView.config) }
    case 'disable':
    case 'enable':
      return runServerToggle(parsed.form, parsed.id, registry, effectiveView)
  }
}

/** Sentinel returned by {@link raceWriteAck} when the caller's WAIT was cut
 * short by the invocation signal (the write itself keeps running). */
const WRITE_ABANDONED: unique symbol = Symbol('mcp-adapter.write-abandoned')

/**
 * Await one persistence write, giving up the wait as soon as `signal` aborts.
 * The losing write keeps running in the background — `Promise.race` only
 * cancels the waiting, never the work — and the raced promise is subscribed
 * either way, so a late background failure cannot surface as unhandled.
 */
async function raceWriteAck<T>(
  write: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T | typeof WRITE_ABANDONED> {
  if (signal === undefined) return write
  // An already-aborted caller must not see a raced write win the settlement
  // race merely by subscription order: report abandonment outright and keep
  // the background write's failure non-fatal.
  if (signal.aborted) {
    write.catch(() => {})
    return WRITE_ABANDONED
  }
  let onAbort: (() => void) | undefined
  const abandoned = new Promise<typeof WRITE_ABANDONED>(resolve => {
    if (signal.aborted) resolve(WRITE_ABANDONED)
    else {
      onAbort = () => resolve(WRITE_ABANDONED)
      signal.addEventListener('abort', onAbort, { once: true })
    }
  })
  try {
    return await Promise.race([write, abandoned])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

/** Execute one validated /mcp disable|enable against the ensured registry. */
async function runServerToggle(
  form: 'disable' | 'enable',
  id: number,
  registry: ServerIdRegistry | undefined,
  view: McpCommandView,
): Promise<McpCommandOutcome> {
  const wantDisable = form === 'disable'
  if (registry === undefined || view.writeGate === undefined) {
    return {
      kind: 'error',
      text: `"/mcp ${form}" needs the persistent gate store to record server state, `
        + 'and it is not available in this process',
    }
  }
  const liveServers = new Set(liveServerNames(view.schemas, view.config))
  const server = serverNameById(registry, id)
  if (server === undefined || !liveServers.has(server)) {
    const why = server === undefined
      ? `no live MCP server carries id ${id}`
      : `"${server}" carries id ${id} but has no visible tools in this scope right now`
    return { kind: 'error', text: `${why} — run "/mcp" for the assigned ids\n\n${MCP_COMMAND_USAGE}` }
  }
  const toggle = setServerDisabledState(registry, server, wantDisable)
  if (!toggle.changed) {
    return {
      kind: 'success',
      text: wantDisable
        ? `server "${server}" (id ${id}) is already disabled — nothing changed ("/mcp enable ${id}" restores it)`
        : `server "${server}" (id ${id}) is not disabled — nothing changed`,
    }
  }
  try {
    const settled = await raceWriteAck(view.writeGate(toggle.registry), view.signal)
    if (settled === WRITE_ABANDONED) {
      // The signal cut only the WAIT; the write keeps running to completion.
      return {
        kind: 'error',
        text: `"/mcp ${form} ${id}" — persist interrupted before confirming; rerun \`/mcp config\` to check the actual state`,
      }
    }
  } catch (error) {
    return {
      kind: 'error',
      text: `"/mcp ${form} ${id}" could not be persisted: ${error instanceof Error ? error.message : String(error)} — state unchanged`,
    }
  }
  return {
    kind: 'success',
    text: wantDisable
      ? `server "${server}" (id ${id}) disabled — its tools fold out of every prompt until "/mcp enable ${id}"`
      : `server "${server}" (id ${id}) enabled — back to normal folding/catalog/dispatch under the same id`,
  }
}



/**
 * Whether a value is this plugin's structured-error wrap (single `error`
 * string key) — rendered as plain text, never delegated to a child.
 */
function isStructuredError(value: unknown): value is { error: string } {
  return typeof value === 'object' && value !== null
    && Object.keys(value).length === 1
    && typeof (value as { error?: unknown }).error === 'string'
}

/**
 * Render a canonical meta-tool value as model-facing text: structured
 * errors read best plain, everything else round-trips as pretty JSON.
 */
function renderValue(value: unknown): ContentBlock[] {
  if (isStructuredError(value)) {
    return [{ type: 'text', text: value.error }]
  }
  const text = JSON.stringify(value, null, 2)
  return [{ type: 'text', text: text === undefined ? '(no JSON result)' : text }]
}

/** Parse the child tool name out of one mcp_call argument object. */
function childToolName(args: unknown): string | undefined {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return undefined
  const tool = (args as { tool?: unknown }).tool
  return typeof tool === 'string' && tool !== '' ? tool : undefined
}

/**
 * Extract the arguments payload mcp_call forwards (or would forward) to the
 * child — the exact `?? {}` fallback {@link dispatchMcpCall} applies.
 */
function childArguments(args: unknown): unknown {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) return {}
  return (args as { arguments?: unknown }).arguments ?? {}
}

/**
 * Render one mcp_call outcome by delegating to the dispatched child's own
 * `output.render`, so model-facing text is exactly what a native call of the
 * child would produce. Falls back to the generic JSON rendering whenever the
 * value is this plugin's structured-error wrap, the child cannot be resolved
 * from the arguments, or the child's render throws (the value's shape is the
 * child's contract, not this tool's).
 * @param metaArgs - the frozen mcp_call arguments (`{ tool, arguments? }`).
 * @param value - the dispatched child's resolved value (or an error wrap).
 * @param resolveChild - definition resolver (unscoped view is fine here —
 *   render is a pure display projection).
 * @returns the model-facing content blocks.
 */
export function renderDispatched(
  metaArgs: unknown,
  value: unknown,
  resolveChild: (name: string) => ToolDefinition | undefined,
): ContentBlock[] {
  if (isStructuredError(value)) return renderValue(value)
  const name = childToolName(metaArgs)
  if (name === undefined) return renderValue(value)
  const child = resolveChild(name)
  if (child === undefined) return renderValue(value)
  try {
    return child.output.render(childArguments(metaArgs), value as JsonValue)
  } catch {
    return renderValue(value)
  }
}

/**
 * Forward one successful mcp_call outcome to the dispatched child's own
 * `finalizeContent`, restoring child-owned rich projections (image
 * attachments).
 *
 * Why this is needed: the official mcp-client stages image projections in a
 * `WeakMap<ToolExecution, PreparedProjection>` filled by its executor
 * (`packages/mcp/mcp-client/src/tools.ts:255`, `:354-358`) and hands them
 * back from `finalizeContent` (`:262-270`) — but the registry invokes
 * `finalizeContent` only for the OUTER executed definition
 * (`packages/core/tools/src/index.ts:1649-1654`), which here is `mcp_call`.
 * Without forwarding, the child's projection never runs and image results
 * degrade to their base64-in-text fallback.
 *
 * Mechanics: the child is re-resolved from `metaArgs.tool`; a child-view
 * success result is synthesized with `content` computed by the child's own
 * `output.render` (the same fallback the registry would have produced for a
 * native call, so the child's value/fallback equality guards still pass);
 * and the child's `finalizeContent` is invoked with the EXACT `exec` object
 * dispatch forwarded to `child.execute` — same object identity, so the
 * child's WeakMap lookup hits.
 *
 * Failure paths never project: an `isError` result and this plugin's
 * structured-error wraps return `undefined` immediately; a child without
 * `finalizeContent`, an unresolvable child, or a throwing child callback
 * (the contract demands total callbacks) also degrade to `undefined`, which
 * preserves the registry-computed content.
 *
 * @param metaArgs - the frozen mcp_call arguments (`{ tool, arguments? }`).
 * @param result - the registry-normalized mcp_call outcome.
 * @param exec - the mcp_call execution object that was forwarded verbatim
 *   to the child body — the child's projection WeakMap key.
 * @param resolveChild - scope-aware definition resolver.
 * @returns replacement content from the child's finalizer, or `undefined`
 *   to preserve the registry-computed content.
 */
export function delegateFinalizeContent(
  metaArgs: unknown,
  result: Readonly<ToolExecutionResult>,
  exec: Readonly<ToolExecution>,
  resolveChild: (name: string) => ToolDefinition | undefined,
): ContentBlock[] | undefined {
  try {
    if (result.isError) return undefined
    if (isStructuredError(result.value)) return undefined
    const name = childToolName(metaArgs)
    if (name === undefined) return undefined
    const child = resolveChild(name)
    if (child === undefined || child.finalizeContent === undefined) return undefined
    // The registry renders result.content through mcp_call's output.render,
    // which delegates to this same child render — recompute it here so the
    // child sees the identical fallback a native call would have produced.
    const fallback = child.output.render(childArguments(metaArgs), result.value)
    return child.finalizeContent(exec, { isError: false, value: result.value, content: fallback })
  } catch {
    return undefined
  }
}

/**
 * Build the `mcp_list` meta-tool definition.
 *
 * The execute layer is where the async seam lives: a no-argument call is the
 * pre-seim builder verbatim (no promise, no remote), and only a `query` call
 * consults `options.rankQuery` — and even then only AFTER a candidate pool
 * exists, so a disabled/failed rerank changes the ORDER and nothing else.
 *
 * @param options - catalog knobs (prefix, description limit, optional
 *   rankQuery). MAY be a live options object (plain getters): the factory
 *   reads `prefix`, `servers`, `descriptionLimit`, `getGate` and
 *   `rankQuery` through the object on EVERY execution, so volatile config can
 *   be wired by reference — only the description text freezes at factory
 *   time.
 * @param listSchemas - visible-schemas source (production: `ctx.tools.schemas`,
 *   called with the calling agent so restrictions are respected).
 * @returns the complete tool definition.
 */
export function createMcpListTool(
  options: McpListOptions,
  listSchemas: (scope?: ScopeKey) => readonly ToolSchema[],
): ToolDefinition {
  const { prefix } = options
  return {
    name: MCP_LIST_TOOL_NAME,
    description: [
      'Browse MCP tools registered by the built-in MCP client, without their schemas.',
      `With no arguments: a compact catalog grouped by server — full tool names (like "${prefix}<server>__<tool>") plus short descriptions.`,
      `Pass { "tool": "<full name>" } to expand that tool's complete input schema on demand.`,
      'Pass { "server": "<name>" } to filter the catalog to one server.',
      'Pass { "query": "<what you want to do>" } to get a relevance-ranked shortlist of the tools that match a task — the answer says how many matched in total, and the unfiltered catalog is always one no-argument call away.',
      'Pass { "verbose": true } to inline every tool\'s full schema (expensive — request it only when you actually need many schemas).',
      `Workflow: call ${MCP_LIST_TOOL_NAME} to discover a tool and its schema, then invoke it with ${MCP_CALL_TOOL_NAME}.`,
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: 'Full registered tool name whose schema to expand' },
        server: { type: 'string', description: 'Only list tools of this server' },
        query: { type: 'string', description: 'Optional relevance search over names and descriptions; returns a ranked shortlist instead of the whole catalog' },
        verbose: { type: 'boolean', description: 'Inline every tool\'s full schema' },
      },
      additionalProperties: false,
    },
    output: {
      // Accepts every canonical result shape: { servers }, { tool }, { error }.
      // The ranked subset adds query/ranked/total/note; they are absent from
      // an unranked catalog, so `additionalProperties: false` still holds.
      schema: {
        type: 'object',
        properties: {
          servers: { type: 'array', items: {} },
          tool: {},
          query: { type: 'string' },
          ranked: { type: 'boolean' },
          total: { type: 'number' },
          note: { type: 'string' },
          error: { type: 'string' },
        },
        additionalProperties: false,
      },
      render: (_args: unknown, value: unknown) => renderValue(value),
    },
    execute: async (args: unknown, exec) => {
      const query = normalizeMcpListArgs(args)
      // The calling agent's view: restricted-away tools stay out of the catalog.
      const schemas = listSchemas(exec.agent)
      const gate = options.getGate?.()
      // No query: the pre-seim path, byte-identical, and no jev call at all.
      if (query.query === undefined) return buildMcpListResult(query, schemas, options, gate)
      const pre = listQueryRanking(query, schemas, options, gate)
      if (pre.error !== undefined) return { error: pre.error }
      // Reranking is advisory: a missing hook, a disabled switch, a timeout, a
      // bad answer — or a hook that throws outright — all leave `order`
      // undefined, and the lexical order stands.
      //
      // The pool handed over is the LEXICAL shortlist when the prefilter found
      // anything and the whole visible catalog when it found nothing (the
      // `semantic` fallback) — one call either way, because a semantic
      // reranker is the only thing that can bridge a Chinese query and an
      // English description, and it is free to say "no opinion".
      let order: readonly string[] | undefined
      try {
        order = await options.rankQuery?.(query.query, pre.pool)
      } catch {
        order = undefined
      }
      return buildMcpListResult(query, schemas, options, gate, {
        query: query.query,
        pool: pre.pool.map(candidate => candidate.name),
        total: pre.total,
        ...pre.semantic === true ? { semantic: true } : {},
        ...order === undefined ? {} : { order },
      })
    },
  }
}

/**
 * Optional seams {@link createMcpCallTool} wires into mcp_call. All three are
 * contained: a throwing hook degrades to the pre-seam behavior and never
 * breaks a dispatch.
 */
export interface McpCallHooks {
  /**
   * Near-miss pool for the unknown-tool branch, resolved in the CALLING
   * agent's scope (production: the scope's visible prefix tools). Absent ⇒
   * the pre-seam error text, unchanged.
   */
  didYouMean?: (scope: ScopeKey | undefined) => readonly RankCandidate[]
  /**
   * Async rerank of that pool (production: System One). Resolving to
   * `undefined` or rejecting keeps the lexical order.
   */
  didYouMeanRank?: (
    scope: ScopeKey | undefined,
    tool: string,
    candidates: readonly RankCandidate[],
  ) => Promise<readonly string[] | undefined>
  /**
   * Told about every finished dispatch, success and failure alike (production:
   * the usage store). Receives `tool: undefined` for a call that never named
   * one. Synchronous and best-effort: this is on the hot path, so it must not
   * return a promise and must never be awaited.
   */
  onDispatched?: (event: { tool: string | undefined; error: boolean }) => void
}

/**
 * Build the `mcp_call` meta-tool definition.
 *
 * @param prefix - the configured MCP prefix (dispatch boundary). A thunk is
 *   accepted so volatile config is re-read on every dispatch; a plain string
 *   freezes the boundary at factory time.
 * @param resolve - scope-aware definition resolver (production:
 *   `ctx.tools.get`, called with the calling agent).
 * @param servers - server-name whitelist (default: no filtering). A thunk is
 *   accepted for live volatile config, same as `prefix`.
 * @param getGate - live disabled-server reader (production: the file-backed
 *   gate store's current mirror; default/omitted: nothing is disabled).
 *   Deliberately a callback — the definition object outlives any one gate
 *   snapshot and must observe later /mcp enable/disable writes.
 * @param hooks - the usage/did-you-mean seams (default: none wired).
 * @returns the complete tool definition.
 */
export function createMcpCallTool(
  prefix: string | (() => string),
  resolve: (name: string, scope?: ScopeKey) => ToolDefinition | undefined,
  servers: readonly string[] | (() => readonly string[]) = [],
  getGate?: () => ServerGateState | undefined,
  hooks?: McpCallHooks,
): ToolDefinition {
  const prefixNow = typeof prefix === 'function' ? prefix : () => prefix
  const serversNow = typeof servers === 'function' ? servers : () => servers
  return {
    name: MCP_CALL_TOOL_NAME,
    description: [
      `Invoke one MCP tool by its full registered name (like "${prefixNow()}<server>__<tool>").`,
      `First call ${MCP_LIST_TOOL_NAME} to discover tool names and expand the exact input schema,`,
      'then pass { "tool": "<full name>", "arguments": { ... } }.',
      `Only tools named with the "${prefixNow()}" prefix are dispatchable — anything else is refused.`,
      'The result is the invoked tool\'s own return value, or a structured { "error": ... } you can correct and retry.',
    ].join(' '),
    parameters: {
      type: 'object',
      properties: {
        tool: { type: 'string', description: `Full registered name (see ${MCP_LIST_TOOL_NAME})` },
        arguments: { type: 'object', description: 'Arguments matching the tool\'s expanded schema' },
      },
      required: ['tool'],
      additionalProperties: false,
    },
    output: {
      // Permissive on purpose: the canonical value is the child tool's own
      // resolved value (or a structured { error }); its shape is the child's
      // contract, not this tool's. Rendering delegates to the dispatched
      // child's own output.render so text output matches a native call.
      schema: {},
      render: (args: unknown, value: unknown) =>
        renderDispatched(args, value, name => resolve(name)),
    },
    execute: async (args: unknown, exec) => {
      // The near-miss hook is bound to the CALLING scope here, so dispatch
      // stays scope-agnostic and the pool it ranks is exactly what the model
      // could have called.
      const pool = hooks?.didYouMean === undefined
        ? undefined
        : (): readonly RankCandidate[] => {
            try {
              return hooks.didYouMean?.(exec.agent) ?? []
            } catch {
              return []
            }
          }
      const value = await dispatchMcpCall(
        args,
        prefixNow(),
        name => resolve(name, exec.agent),
        // exec is forwarded VERBATIM — same object identity, which is what the
        // child's WeakMap projection lookup below depends on.
        exec,
        serversNow(),
        getGate?.(),
        pool === undefined ? undefined : {
          candidates: pool,
          ...hooks?.didYouMeanRank === undefined
            ? {}
            : { rerank: (tool, candidates) => hooks.didYouMeanRank?.(exec.agent, tool, candidates) ?? Promise.resolve(undefined) },
        },
      )
      if (hooks?.onDispatched !== undefined) {
        try {
          hooks.onDispatched({ tool: childToolName(args), error: isStructuredError(value) })
        } catch {
          // contained — telemetry never breaks a dispatch
        }
      }
      return value
    },
    // Restore child-owned projections (image attachments): the registry
    // invokes THIS definition's finalizer, so it must forward to the child's
    // with the same exec object dispatch passed to child.execute.
    finalizeContent: (exec, result) =>
      delegateFinalizeContent(exec.arguments, result, exec, name => resolve(name, exec.agent)),
  }
}

// ---- Plugin apply (the only Cordis-touching code) ----

/**
 * Register the two meta-tools and install the assembly folding listener.
 *
 * Failure safety: if either meta-tool registration fails (name collision),
 * both registrations are rolled back, a warning is logged, and NO listener
 * is installed — the official full-schema passthrough stays intact.
 *
 * Server gating: the gate mirror loads synchronously once from the plugin's
 * gate file (`resolveGateDir(config.storageDir.get())`), and every gate
 * consumer reads the CURRENT mirror through {@link getGate} — the plugin
 * keeps no stale copy that could drift from /mcp writes. A corrupt or
 * unreadable document degrades to the empty gate (everything enabled) at
 * load time, keeping the assemble waterfall alive.
 *
 * Config volatility: every knob (prefix/keep/servers/descriptionLimit AND the
 * seven jev* keys) is a volatile reference — 0.1.7 settings-page writes swap
 * values in place WITHOUT remounting the plugin, so nothing captured at apply
 * time may go stale: the waterfall, both meta-tools and the /mcp command all
 * re-read through {@link cfgNow} / {@link jevEnv} per use.
 *
 * System One wiring (the only remote calls in this plugin): the decision log,
 * the usage mirror and the suggestion document all live in the SAME gate
 * directory as gate.json. The seams are wired to exactly three places — the
 * background keep-suggestion batch ({@link maybeSuggestBatch}, fired by the
 * usage counter and awaited by nobody), `mcp_list`'s model-explicit `query`,
 * and `mcp_call`'s unknown-tool branch. Folding, an unqueried catalog, and a
 * successful dispatch touch none of them.
 *
 * Commands: `/mcp` mounts through a runtime `ctx.inject(['commands'], ...)`,
 * so hosts without the commands service keep this plugin fully functional —
 * one warning, no command. A registration name conflict degrades to the same
 * warning independently.
 *
 * @param ctx - plugin context carrying the tool registry.
 * @param config - resolved adapter configuration (volatile live references).
 */
export function apply(ctx: Context, config: AdapterConfig): void {
  const cfgNow = () => ({
    prefix: config.prefix.get(),
    keep: config.keep.get(),
    servers: config.servers.get(),
    descriptionLimit: config.descriptionLimit.get(),
  })

  // Persistent enable/disable state: file-backed gate store (the 0.1.5
  // settings namespace is gone; volatile fields are for user-facing values,
  // which a machine id registry must never be). Reads come from the mirror,
  // writes go through atomically; the storage dir is read once — moving it
  // takes effect on the next plugin restart. On a fresh gate (no gate.json)
  // the store absorbs the pre-0.1.7 `mcp-adapter:` settings state once —
  // fully contained, audit marker under storages/mcp-adapter.
  const gateDir = resolveGateDir(config.storageDir.get())
  const warn = (message: string): void => ctx.logger.warn(message)
  const store = createFileGateStore(gateDir, warn, {
    info: message => ctx.logger.info?.(message),
    home: resolveDshHome(),
  })
  const getGate = (): ServerGateState => store.get()
  const writeGate = (next: ServerIdRegistry): Promise<void> => store.write(next)

  // ---- System One (jev) ----
  //
  // Three durable artifacts, one directory: decisions.jsonl (telemetry, one
  // row per call INCLUDING failures), usage.json (per-tool counters, the
  // input to the suggestion batch) and suggestions.json (the last batch, the
  // thing /mcp suggest renders). All three degrade to "no data" rather than
  // to an error.
  const usage: UsageStore = createUsageStore(gateDir, warn)
  const decisionLog = createDecisionLog(gateDir)
  // Every value is read per call: turning jevEnabled on in the settings page
  // takes effect on the very next dispatch, with no restart.
  const jevEnv: JevRuntime = {
    enabled: () => config.jevEnabled.get() === true,
    config: () => ({
      jevBackend: config.jevBackend.get(),
      jevModel: config.jevModel.get(),
      jevTimeoutMs: config.jevTimeoutMs.get(),
      jevSecretFile: config.jevSecretFile.get(),
      jevLayaFallback: config.jevLayaFallback.get() === true,
      jevLayaUrl: config.jevLayaUrl.get(),
    }),
    log: () => decisionLog,
  }
  const jevNow = (): McpJevOptions => ({
    jevEnabled: jevEnv.enabled(),
    jevBackend: config.jevBackend.get(),
    jevModel: config.jevModel.get(),
    jevTimeoutMs: config.jevTimeoutMs.get(),
    jevSecretFile: config.jevSecretFile.get(),
    jevLayaFallback: config.jevLayaFallback.get() === true,
    jevLayaUrl: config.jevLayaUrl.get(),
  })
  const usageNow = (): McpUsageOptions => ({
    totalCalls: usage.total(),
    toolCount: usageToolCount(usage.get()),
  })

  /**
   * The lazy keep-suggestion batch (seam A). Fired from the usage hook on
   * every multiple of {@link SUGGEST_BATCH_EVERY} total calls, with jev
   * enabled. Strictly fire-and-forget: the dispatch that crossed the
   * threshold returns before any of this runs, and nothing here can fail it.
   *
   * The in-flight guard drops a crossing that lands while a batch is still
   * running — deliberately: the next crossing re-asks with fresher stats, and
   * overlapping batches would spend the same remote budget twice for the same
   * question.
   */
  let suggestInFlight = false
  let suggestWarned = false
  function maybeSuggestBatch(totalCalls: number): void {
    try {
      if (suggestInFlight || !shouldRunSuggestBatch(totalCalls) || !jevEnv.enabled()) return
      const { prefix, keep, servers } = cfgNow()
      const candidates = usageSuggestCandidates(
        usage.get(),
        visibleSchemas(ctx.tools),
        name => shouldFold(name, prefix, keep, servers, getGate()),
      )
      if (candidates.length === 0) return
      suggestInFlight = true
      const run = (async (): Promise<void> => {
        try {
          const records = await askKeepSuggestions(candidates, jevEnv)
          // A failed round (jev down, bad answers) leaves the previous batch
          // in place — the usage record is unaffected either way.
          if (records !== null) await writeSuggestions(gateDir, records)
        } catch (error) {
          if (!suggestWarned) {
            suggestWarned = true
            warn(
              `mcp-adapter: the keep-suggestion batch could not be stored `
              + `(${error instanceof Error ? error.message : String(error)}) — usage keeps recording`,
            )
          }
        } finally {
          suggestInFlight = false
        }
      })()
      void run.catch(() => undefined)
    } catch {
      // contained — the batch is a background nicety, never a dispatch concern
    }
  }

  // Live options object: getters re-resolve volatile config per execution, so
  // catalog/dispatch immediately follow settings-page edits (the list tool's
  // description text is the only factory-time freeze, and it is cosmetic).
  const listDefinition = createMcpListTool(
    {
      get prefix() { return cfgNow().prefix },
      get servers() { return cfgNow().servers },
      get descriptionLimit() { return cfgNow().descriptionLimit },
      getGate,
      // Seam B: only ever reached for an explicit `query` call.
      rankQuery: async (query, candidates) => rankListQuery(query, candidates, jevEnv),
    },
    scope => visibleSchemas(ctx.tools, scope),
  )
  const callDefinition = createMcpCallTool(
    () => cfgNow().prefix,
    (name, scope) => ctx.tools.get(name, scope),
    () => cfgNow().servers,
    getGate,
    {
      // Seam C: the pool is the CALLING scope's visible tools, built per
      // dispatch (restrictions and re-syncs are reflected immediately).
      didYouMean: scope => didYouMeanPool(visibleSchemas(ctx.tools, scope), cfgNow(), getGate()),
      didYouMeanRank: (_scope, tool, candidates) => rankDidYouMean(tool, candidates, jevEnv),
      // Usage accounting: every finished dispatch, success and failure alike.
      onDispatched: event => {
        if (event.tool === undefined) return
        maybeSuggestBatch(usage.record(event.tool, event.error))
      },
    },
  )

  const disposers: Array<() => void> = []
  // Fold-seam posture of the running host, settled by the first observed
  // assembly and read by the /mcp command handler: a presentation that
  // carries `tools` is foldable (hosts up to 0.2.1-rc.x); a tools-less one
  // means the host appends provider-owned declarations after the waterfall
  // (dsh >= 0.2.2-rc.1) and folding is structurally unavailable. Until the
  // first observation the latch stays 'unknown' and /mcp renders
  // historically.
  let foldCarrier: FoldCarrier = 'unknown'
  try {
    disposers.push(ctx.tools.register(listDefinition))
    disposers.push(ctx.tools.register(callDefinition))
  } catch (error) {
    for (const dispose of disposers) dispose()
    ctx.logger.warn(
      `mcp-adapter: meta-tool registration failed (${error instanceof Error ? error.message : String(error)}) `
      + '— keeping the official full-schema prompt passthrough',
    )
    return
  }
  ctx.effect(() => () => {
    for (const dispose of disposers) dispose()
  }, 'mcp-adapter.metaTools')

  // Registered on this plugin's (host-level) context, so the listener sees
  // every scope's assemblies — the same pattern as the upstream invariant
  // companion. Listener return values are authoritative: rewrite `tools`
  // AFTER `next()` so the fold observes the fully assembled state.
  const buildUiSnapshot = (scope?: unknown): McpUiSnapshot => {
    const schemas = visibleSchemas(ctx.tools, scope as never)
    const { prefix, keep, servers } = cfgNow()
    const gate = getGate()
    const usage = usageNow()
    const byServer = new Map<string, McpServerSnapshot>()
    let totalTools = 0
    let foldedTools = 0
    let keptTools = 0
    const disabledNames = Object.entries(gate.serverIds)
      .filter(([, id]) => gate.disabled.includes(id))
      .map(([name]) => name)
      .sort((a, b) => a.localeCompare(b))
    const disabledSet = new Set(disabledNames)
    for (const s of schemas) {
      if (!s.name.startsWith(prefix)) continue
      totalTools += 1
      const srvId = serverOfToolName(s.name, prefix) || '(default)'
      const entry = byServer.get(srvId) ?? {
        id: srvId,
        tools: 0,
        folded: 0,
        kept: 0,
        disabled: disabledSet.has(srvId),
      }
      entry.tools += 1
      if (shouldFold(s.name, prefix, keep, servers, gate)) {
        entry.folded += 1
        foldedTools += 1
      } else {
        entry.kept += 1
        keptTools += 1
      }
      byServer.set(srvId, entry)
    }
    const metaToolsLive = ctx.tools.get(MCP_LIST_TOOL_NAME, scope as never) === listDefinition
      && ctx.tools.get(MCP_CALL_TOOL_NAME, scope as never) === callDefinition
    return {
      prefix,
      foldCarrier,
      metaToolsLive,
      totalTools,
      foldedTools,
      keptTools,
      servers: [...byServer.values()].sort((a, b) => a.id.localeCompare(b.id)),
      usageCalls: usage.totalCalls,
      usageErrors: 0,
      usageTools: usage.toolCount,
      serverAllowlist: [...servers],
      keepList: [...keep],
      disabledServers: disabledNames,
    }
  }
  const uiSurface = mountUiSurface({ ctx, getSnapshot: () => buildUiSnapshot() })
  ctx.effect(() => () => {
    uiSurface.dispose()
  }, 'mcp-adapter.uiSurface')

  ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const assembled = await next()
    // Fail-open per scope: fold only while BOTH meta-tools resolve (in the
    // assembling scope) to exactly this plugin's own definitions — a
    // missing, shadowed, or foreign `mcp_list`/`mcp_call` means passthrough.
    const metaToolsLive = ctx.tools.get(MCP_LIST_TOOL_NAME, context.scope) === listDefinition
      && ctx.tools.get(MCP_CALL_TOOL_NAME, context.scope) === callDefinition
    // Volatile knobs are re-read per assembly: settings-page edits reach the
    // next prompt without a plugin remount.
    const { prefix, keep, servers } = cfgNow()
    // Host posture (dsh >= 0.2.2-rc.1): tool declarations are provider-owned.
    // The waterfall transforms a PromptPresentation WITHOUT `tools` and the
    // host appends the provider-collected list after this waterfall — the
    // fold seam is structurally gone, so a tools-less presentation must pass
    // through untouched (rewriting sections we do not own is never correct).
    // The runtime shape check bridges both host lines from one build.
    if (!Array.isArray((assembled as { tools?: unknown }).tools)) {
      foldCarrier = 'provider-owned'
      return assembled
    }
    foldCarrier = 'presentation'
    const folded = foldPromptAssembly(assembled as unknown as AssemblyWithTools, { prefix, keep, servers }, metaToolsLive, getGate())
    // Same-reference contract: foldPromptAssembly hands back the input
    // object when it changes nothing — return the host's object itself in
    // that case (the assertion is runtime-verified by the Array.isArray
    // check above; a folded copy only ever adds/replaces `tools`).
    if (folded === (assembled as unknown)) return assembled
    uiSurface.refresh()
    return folded as unknown as typeof assembled
  })

  // Status + server toggles on the platform command service (visible in TUI
  // completion and web slash panels). The service is mounted SOFTLY: unlike
  // a static `inject` entry, an absent commands service only costs the
  // command — the meta-tools, waterfall, and gating load regardless.
  if (typeof ctx.inject !== 'function') {
    ctx.logger.warn(
      `mcp-adapter: context cannot inject services — "/${MCP_COMMAND_NAME}" is unavailable; `
      + 'folding and meta-tools keep working',
    )
  } else {
    let mounted = false
    // Deferred so a callback that fires synchronously (services already
    // present) does not trip over the not-yet-assigned handle.
    let mountCheck: ReturnType<typeof setTimeout> | undefined
    ctx.inject(['commands'], (ccmds) => {
      mounted = true
      if (mountCheck !== undefined) clearTimeout(mountCheck)
      try {
        const commandDisposer = ccmds.commands.register({
          name: MCP_COMMAND_NAME,
          description: 'Show MCP status; disable/enable MCP servers',
          input: { hint: '[list [server|tool] | config | suggest | ui | disable <id> | enable <id>]' },
          handler: async invocation => {
            const trimmed = invocation.rawInput.trim().toLowerCase()
            // The receiving agent's restricted view; an absent agent degrades to
            // the global registry view (`schemas()` without scope).
            const scope = invocation.agent ?? undefined
            if (trimmed === 'ui' || trimmed === 'panel') {
              if (uiSurface.active) {
                uiSurface.openPanel()
                return { kind: 'success' as const, text: 'Opened MCP Adapter panel.' }
              }
              const schemas = visibleSchemas(ctx.tools, scope)
              const metaToolsLive = ctx.tools.get(MCP_LIST_TOOL_NAME, scope) === listDefinition
                && ctx.tools.get(MCP_CALL_TOOL_NAME, scope) === callDefinition
              const gate = getGate()
              return executeMcpCommand({
                rawInput: '',
                schemas,
                config: { ...cfgNow(), gate, jev: jevNow(), usage: usageNow() },
                metaToolsLive,
                foldCarrier,
                gate,
                signal: invocation.signal,
                writeGate,
                suggestions: [],
              })
            }
            const schemas = visibleSchemas(ctx.tools, scope)
            const metaToolsLive = ctx.tools.get(MCP_LIST_TOOL_NAME, scope) === listDefinition
              && ctx.tools.get(MCP_CALL_TOOL_NAME, scope) === callDefinition
            // ONE snapshot per execution keeps config.gate and view.gate identical;
            // volatile knobs are re-read per invocation (live settings-page edits).
            const gate = getGate()
            // The suggestion batch is read per invocation and ONLY for
            // `/mcp suggest` (it is rewritten in the background). A failed
            // read degrades to "no suggestions" — this is a display, it must
            // never fail the command.
            const suggestions = parseMcpCommandInput(invocation.rawInput).form === 'suggest'
              ? await readSuggestions(gateDir, warn).catch(() => [] as SuggestionRecord[])
              : []
            return executeMcpCommand({
              rawInput: invocation.rawInput,
              schemas,
              config: { ...cfgNow(), gate, jev: jevNow(), usage: usageNow() },
              metaToolsLive,
              foldCarrier,
              gate,
              signal: invocation.signal,
              writeGate,
              suggestions,
            })
          },
        })
        // Disposing the injected fiber disposes exactly this registration;
        // if the service restarts, cordis re-runs this callback and a fresh
        // registration takes its place.
        return () => commandDisposer()
      } catch (error) {
        ccmds.logger.warn(
          `mcp-adapter: "/${MCP_COMMAND_NAME}" command registration failed `
          + `(${error instanceof Error ? error.message : String(error)}) — meta-tools keep working`,
        )
      }
    })
    // One heads-up for hosts that genuinely never compose the commands
    // service; cancelled by the mount above whenever it lands.
    mountCheck = setTimeout(() => {
      if (!mounted) {
        ctx.logger.warn(
          `mcp-adapter: no platform commands service — "/${MCP_COMMAND_NAME}" is unavailable; `
          + 'folding and meta-tools keep working',
        )
      }
    }, 0)
  }
}
